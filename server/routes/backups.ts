import express, { Request, Response } from "express";
import { randomBytes, createHash } from "node:crypto";
import { auth, AuthRequest, isExecutiveRole } from "../middleware/auth";
import prisma from "../prisma/client";
import {archive,BackupStorageError,freeBytes,history,removeFile,store} from "../lib/backup/store";
import {backupSpaceError,BackupSetupError,config,start} from "../lib/backup/run";

const router=express.Router();
router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});
const tickets=new Map<string,{job:string;actor:number;expires:number}>();
const digest=(token:string)=>createHash("sha256").update(token).digest("hex");
const transfers=new Set<string>();

function expireLocalCopies(){
  const {db}=store();
  const cutoff=new Date(Date.now()-86400000).toISOString();
  for(const row of db.prepare("SELECT id FROM jobs WHERE target='local' AND status='ready' AND finishedAt<?").all(cutoff)){
    const id=String(row.id);
    if(transfers.has(id))continue;
    removeFile(archive(id));
    db.prepare("UPDATE jobs SET status='expired' WHERE id=?").run(id);
  }
}
setInterval(()=>{if(process.env.BACKUP_MOUNT)try{expireLocalCopies();}catch{console.error("Backup disk maintenance unavailable");}},3600000).unref();

async function permitted(id:number) {
  const user=await prisma.user.findUnique({where:{id},select:{role:true,email:true}});
  return !!user && (isExecutiveRole(user.role) || user.role === "RECEPTIONIST") && user.email.toLowerCase()!==process.env.PLAY_REVIEW_EMAIL?.trim().toLowerCase();
}

// A browser navigation streams to the download manager without storing gigabytes
// in JavaScript memory. The single-use capability is posted in the request body.
router.post("/file",async(req:Request,res:Response)=>{
  const key=digest(typeof req.body?.ticket==="string"?req.body.ticket:"");
  const ticket=tickets.get(key);tickets.delete(key);
  if(!ticket || ticket.expires<=Date.now() || !(await permitted(ticket.actor)))return res.status(403).json({message:"Download authorization expired or was denied. Return to the backup dashboard and try again."});
  const job=history(ticket.job);
  if(!job || job.status!=="ready")return res.status(410).json({message:"This backup is no longer available to download."});
  if(transfers.has(job.id))return res.status(409).json({message:"A download for this backup is already in progress."});
  const {db}=store();
  const attempt=db.prepare("INSERT INTO downloads(jobId,actor,startedAt,status) VALUES(?,?,?,'sending')").run(job.id,ticket.actor,new Date().toISOString()).lastInsertRowid;
  transfers.add(job.id);
  res.download(archive(job.id),"idps-"+job.startedAt.slice(0,10)+"-"+job.id+".dump.age",err=>{
    transfers.delete(job.id);
    db.prepare("UPDATE downloads SET status=?,finishedAt=? WHERE id=?").run(err?"interrupted":"sent",new Date().toISOString(),attempt);
    if(err && !res.headersSent)res.status(503).json({message:"Could not read the backup archive from the server disk."});
    else if(err)res.destroy();
  });
});
router.use(auth,async(req:AuthRequest,res,next)=>{
  if (!await permitted(Number(req.user.userId))) {
    return res.status(403).json({ message: "Your account does not have permission to manage school backups." });
  }
  next();
});
router.get("/",(_req,res)=>{
  expireLocalCopies();
  const {db}=store();
  const available=freeBytes();
  let startupError=backupSpaceError(available);
  try { config(); }
  catch(error) {
    if (!(error instanceof BackupSetupError)) throw error;
    startupError=error.message;
  }
  res.json({freeBytes:available,startupError,jobs:db.prepare("SELECT * FROM jobs ORDER BY startedAt DESC LIMIT 200").all(),
    downloads:db.prepare("SELECT * FROM downloads ORDER BY id DESC LIMIT 200").all()});
});
router.post("/",(req:AuthRequest,res)=>{
  const target=req.body?.target;
  if(target!=="local" && target!=="server")return res.status(400).json({message:"Choose a valid backup destination."});
  try {expireLocalCopies();return res.status(202).json({id:start(target,Number(req.user.userId))});}
  catch(error){
    if (error instanceof BackupSetupError) return res.status(409).json({message:error.message});
    throw error;
  }
});
router.delete("/:id",(req:AuthRequest,res)=>{
  const job=history(req.params.id);
  if(!job || job.target!=="server" || job.status!=="ready")return res.sendStatus(404);
  if(transfers.has(job.id))return res.status(409).json({message:"A download is active."});
  const {db}=store();
  const newer=db.prepare("SELECT id FROM jobs WHERE target='server' AND status='ready' AND startedAt>? LIMIT 1").get(job.startedAt);
  if(!newer)return res.status(409).json({message:"Keep the most recent server archive."});
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO retirements VALUES(?,?,?)").run(job.id,Number(req.user.userId),new Date().toISOString());
    db.prepare("UPDATE jobs SET status='retiring' WHERE id=?").run(job.id);
    db.exec("COMMIT");
  } catch(e){db.exec("ROLLBACK");throw e;}
  removeFile(archive(job.id));
  db.prepare("UPDATE jobs SET status='retired' WHERE id=?").run(job.id);
  return res.sendStatus(204);
});
router.post("/:id/ticket",(req:AuthRequest,res)=>{
  expireLocalCopies();
  const job=history(req.params.id);
  if(!job || job.status!=="ready")return res.sendStatus(404);
  for(const [key,t] of tickets)if(t.expires<=Date.now())tickets.delete(key);
  const token=randomBytes(32).toString("base64url");
  tickets.set(digest(token),{job:job.id,actor:Number(req.user.userId),expires:Date.now()+60000});
  return res.json({ticket:token});
});
router.use((err: unknown, req: Request, res: Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const failure = err as {code?: string; errcode?: number};
  // Log only operational codes. Prisma errors can contain connection details.
  const code = failure?.code;
  let message = "Could not read the backup history. Check the school-backend logs.";
  if (err instanceof BackupStorageError) message = err.message;
  else if (code === "ENOENT" || code === "ENOTDIR") message = "A backup path is missing. Check that BACKUP_MOUNT exists on the backend host.";
  else if (["EACCES", "EPERM", "EROFS"].includes(code || "") || [8, 14].includes((failure?.errcode ?? 0) & 255)) message = "The backend service user cannot open the backup catalog for writing. Check disk ownership, permissions and mount mode.";
  else if (code === "ENOSPC" || ((failure?.errcode ?? 0) & 255) === 13) message = "The backup disk is full. Check available space on the host.";
  else if (code === "ERR_UNKNOWN_BUILTIN_MODULE") message = "The backend runtime lacks node:sqlite. Run school-backend with Node 24 and restart PM2.";
  else if (/^P[0-9]{4}$/.test(code || "")) message = "The backup service could not verify account access in the school database.";
  console.error("Backup service unavailable", {method: req.method, code, sqliteCode: failure?.errcode, message});
  return res.status(503).json({message});
});
export default router;
