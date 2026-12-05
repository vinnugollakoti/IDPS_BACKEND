import type { Response } from 'express';
import prisma from '../prisma/client';
import { Gender, Relation, Qualification, MotherTongue, SocialCategory, BloodGroup } from '../generated/prisma/enums';
import { AuthRequest, isSchoolAdministratorRole } from '../middleware/auth';
import { serverCache } from '../utils/cache';
import { logAudit } from '../utils/audit';

class Invalid extends Error {}
function field(v: unknown, label: string, max: number, required=false, pattern?: RegExp) {
  const s = typeof v === 'string' ? v.trim() : '';
  if ((!s && required) || s.length > max || (s && pattern && !pattern.test(s))) throw new Invalid('Check '+label+'.');
  return s;
}
function choice<T extends string>(options: Record<string,T>, value: unknown, label: string): T {
  if (!Object.values(options).includes(value as T)) throw new Invalid('Select a valid '+label+'.');
  return value as T;
}
function date(v: unknown, label: string) {
  if (!v) return null;
  const s = field(v,label,10,true,/^\d{4}-\d{2}-\d{2}$/);
  const d = new Date(s+'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0,10)!==s) throw new Invalid('Check '+label+'.');
  return d;
}
export async function enrolStudent(req: AuthRequest,res: Response) {
  if (!isSchoolAdministratorRole(req.user?.role)) return res.sendStatus(403);
  try {
    const b=req.body ?? {};
    const name=field(b.name,'student name',180,true), gender=choice(Gender,b.gender,'student gender');
    const classId=Number(b.classId), busId=b.busId ? Number(b.busId) : null;
    if (!Number.isSafeInteger(classId)||classId<1||(busId!==null&&(!Number.isSafeInteger(busId)||busId<1))) throw new Invalid('Select a valid class and transport option.');
    const admissionno=field(b.admissionno,'admission number',80), dob=date(b.dob,'birth date'), admissiondate=date(b.admissiondate,'admission date');
    if (dob && (+dob>Date.now() || (admissiondate && admissiondate<dob))) throw new Invalid('Check birth and admission dates.');
    const studentData={name,gender,classId,busId,dob,admissiondate,address:field(b.address,'address',600)||null,pincode:field(b.pincode,'PIN code',6,false,/^\d{6}$/)||null,
      adharnumber:field(b.adharnumber,'student Aadhaar',12,false,/^\d{12}$/)||null,
      bloodgroup:b.bloodgroup?choice(BloodGroup,b.bloodgroup,'blood group'):null,mothertongue:b.mothertongue?choice(MotherTongue,b.mothertongue,'mother tongue'):null,socialcategory:b.socialcategory?choice(SocialCategory,b.socialcategory,'category'):null};
    if (!Array.isArray(b.parents)||!b.parents.length||b.parents.length>3) throw new Invalid('Include one to three parents or guardians.');
    const parents=b.parents.map((p:any)=>{
      const email=field(p?.email,'parent email',254,true,/^[^\s@]+@[^\s@]+\.[^\s@]+$/).toLowerCase();
      if(p.mode==='existing') return {email,details:null};
      if(p.mode!=='new') throw new Invalid('Choose a parent account option.');
      const relation=choice(Relation,p.relation,'relationship');
      return {email,details:{name:field(p.name,'parent name',180,true),gender:choice(Gender,p.gender,'parent gender'),relation,
        phone1:field(p.phone1,'primary mobile',15,true,/^\+?\d{10,14}$/),phone2:field(p.phone2,'alternate mobile',15,false,/^\+?\d{10,14}$/)||null,
        qualification:p.qualification?choice(Qualification,p.qualification,'qualification'):null,adharnumber:field(p.adharnumber,'parent Aadhaar',12,false,/^\d{12}$/)||null}};
    });
    if(new Set(parents.map((p:{email:string})=>p.email)).size!==parents.length) throw new Invalid('Use a different email for each parent.');
    const student=await prisma.$transaction(async tx=>{
      if(admissionno && await tx.student.findFirst({where:{admissionno:{equals:admissionno,mode:'insensitive'}},select:{id:true}})) throw new Invalid('This admission number is already in use.');
      const links=[];
      for(const {email,details} of parents){
        const user=await tx.user.findFirst({where:{email:{equals:email,mode:'insensitive'}},select:{role:true,parent:{select:{id:true}}}});
        if(!details){
          if(user?.role!=='PARENT'||!user.parent) throw new Invalid('No parent account matches '+email+'. Check the email or choose New parent.');
          links.push({parentId:user.parent.id});
        } else {
          if(user) throw new Invalid('An account already uses '+email+'. To link a sibling, choose Existing parent.');
          const {gender,...parent}=details;
          const created=await tx.parent.create({data:{...parent,type:parent.relation==='Father'?'FATHER':parent.relation==='Mother'?'MOTHER':'GUARDIAN',user:{create:{name:parent.name,email,role:'PARENT',gender}}},select:{id:true}});
          links.push({parentId:created.id});
        }
      }
      const row=await tx.student.create({data:{...studentData,parents:{create:links}},select:{id:true}});
      return tx.student.update({where:{id:row.id},data:{admissionno:admissionno||'ADM-'+row.id,studentCode:'S-'+String(row.id).padStart(3,'0')},select:{id:true,name:true,studentCode:true}});
    },{isolationLevel:'Serializable',timeout:15000});
    serverCache.clear();
    void logAudit({req,action:'ENROL_STUDENT',tag:'STUDENT',details:'Enrolled student and linked family accounts',entityType:'Student',entityId:student.id});
    return res.status(201).json({data:student});
  }catch(e:any){
    if(e instanceof Invalid) return res.status(400).json({message:e.message});
    if(e?.code==='P2003') return res.status(400).json({message:'The selected class or bus is no longer available.'});
    if(['P2002','P2034'].includes(e?.code)) return res.status(409).json({message:'Records changed during enrolment. Check the directory before retrying.'});
    console.error('[student enrolment]',{code:e?.code,type:e?.name});
    return res.status(500).json({message:'Could not complete enrolment.'});
  }
}
