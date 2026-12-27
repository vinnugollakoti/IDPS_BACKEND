import type { RequestHandler } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import prisma from "../prisma/client";
import { generateToken } from "../middleware/jwt";
import { isReservedPlayReviewEmail, issuePlayReviewSession, playReviewEmail, playReviewProfile } from "../middleware/playReview";
import { allowedModulesForRole } from "./modulePermissions";
import { createParentDeviceSession } from "./parentDeviceSession";

const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const adminRoles = ["PRINCIPAL", "DIRECTOR", "CHAIRMAN", "RECEPTIONIST"];
const allowed = new Map([
  ["admin", adminRoles], ["teacher", [...adminRoles, "TEACHER"]], ["parent", ["PARENT"]], ["driver", ["DRIVER"]],
]);
export const legacyOtpEnabled: RequestHandler = (_req, res, next) => {
  if (process.env.DISABLE_EMAIL_OTP === "true") { res.status(410).json({message:"Sign in with Google using the latest app."}); return; }
  next();
};
export const createGoogleLogin = (resolveKey: JWTVerifyGetKey): RequestHandler => async (req, res) => {
  const audience = (process.env.GOOGLE_OAUTH_CLIENT_IDS ?? "").split(",").map(x=>x.trim()).filter(Boolean);
  const roles = allowed.get(req.body?.app);
  const credential = req.body?.credential;
  if (!audience.length) { res.status(503).json({message:"Google sign-in is not configured yet."}); return; }
  if (!roles || typeof credential !== 'string' || !credential || credential.length > 8192) {
    res.status(400).json({message:"Invalid Google sign-in request."}); return;
  }
  let claims;
  try {
    ({payload: claims} = await jwtVerify(credential, resolveKey, { audience, issuer: ["accounts.google.com","https://accounts.google.com"],
      algorithms:["RS256"], requiredClaims:["sub","exp","iat"], maxTokenAge:"10m" }));
  } catch { res.status(401).json({message:"Google could not verify this sign-in. Try again."}); return; }
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const subject = claims.sub;
  // A third-party Google account's verified email may no longer belong to it.
  if (typeof subject !== "string" || !subject.trim() || !email || claims.email_verified !== true ||
      !(email.endsWith("@gmail.com") || (typeof claims.hd === "string" && claims.hd.length > 0))) {
    res.status(403).json({message:"Use a Gmail or Google Workspace account registered with the school."}); return;
  }
  // App/platform select the client flow, never the identity. Reserved addresses must
  // never reach school account lookup, even if a matching staff row exists.
  if (isReservedPlayReviewEmail(email)) {
    const app = req.body.app;
    if (email !== playReviewEmail || (app !== "teacher" && app !== "parent") || req.body.platform !== "android") {
      res.status(403).json({message:"This account is not authorized for this app."}); return;
    }
    res.json({ token: issuePlayReviewSession(subject, app), user: playReviewProfile(app) });
    return;
  }
  try {
    const matches = await prisma.user.findMany({where:{email:{equals:email,mode:"insensitive"}},take:2,
      select:{id:true,name:true,email:true,role:true,gender:true,honorific:true,photoUrl:true,googleSubject:true,
        teacher:{select:{id:true,phone:true,photo:true}},parent:{select:{id:true}},userPermissions:{select:{module:true,isAllowed:true}}}});
    const user = matches[0];
    if (matches.length!==1 || !user || !roles.includes(user.role) || (user.role==="PARENT" && !user.parent) ||
        (user.googleSubject && user.googleSubject!==subject)) {
      res.status(403).json({message:"This Google account is not authorized for this app. Contact the school office."}); return;
    }
    if (!user.googleSubject) {
      const bound = await prisma.user.updateMany({where:{id:user.id,email:user.email,role:user.role,googleSubject:null},data:{googleSubject:subject}});
      if(!bound.count) { res.status(409).json({message:"Account settings changed. Please sign in again."}); return; }
    }
    const { googleSubject: _, userPermissions, ...profile } = user;
    const token = user.role==="PARENT" ? await createParentDeviceSession(user.id) : generateToken(user.id,user.role);
    res.json({token,user:{...profile,photoUrl:profile.photoUrl||profile.teacher?.photo,allowedModules:allowedModulesForRole(user.role,userPermissions)}});
  } catch (e: any) {
    if (e?.code==="P2002") { res.status(403).json({message:"This Google account is already linked. Contact the school office."}); return; }
    console.error("[google sign-in]",{code:e?.code,name:e?.name});
    res.status(503).json({message:"Could not sign in right now. Try again."});
  }
};

export const googleLogin = createGoogleLogin(keys);
