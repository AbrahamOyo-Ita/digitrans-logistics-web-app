import crypto from 'node:crypto';

// Test double for Supabase Auth (GoTrue) and Resend at the HTTP boundary.
export const jwt=claims=>`${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,...claims})).toString('base64url')}.sig`;

export function fakeGotrue(){
  const users=new Map(),recovery=new Map(),emails=[];
  const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const view=u=>({id:u.id,aud:'authenticated',role:'authenticated',email:u.email,app_metadata:u.app_metadata,user_metadata:u.user_metadata,factors:u.factors||[],created_at:u.created_at});
  const session=(u,aal='aal1')=>({access_token:jwt({sub:u.id,aal,app_metadata:{session_version:u.app_metadata.session_version}}),refresh_token:`r-${u.id}`,token_type:'bearer',expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,user:view(u)});
  async function handle(url,o={}){
    const u=new URL(url),method=(o.method||'GET').toUpperCase(),body=o.body?JSON.parse(o.body):{};
    if(u.href==='https://api.resend.com/emails'){emails.push(body);return json({id:`email-${emails.length}`});}
    const p=u.pathname.replace('/auth/v1','');
    if(p==='/admin/users'&&method==='POST'){
      if([...users.values()].some(x=>x.email===body.email))return json({code:422,msg:'A user with this email address has already been registered'},422);
      const user={id:crypto.randomUUID(),email:body.email,password:body.password,app_metadata:body.app_metadata||{},user_metadata:body.user_metadata||{},created_at:new Date().toISOString()};
      users.set(user.id,user);return json(view(user));
    }
    const m=p.match(/^\/admin\/users\/([^/]+)$/);
    if(m){
      const user=users.get(m[1]);if(!user)return json({msg:'User not found'},404);
      if(method==='GET')return json(view(user));
      if(method==='PUT'){Object.assign(user,{...(body.password?{password:body.password}:{}),...(body.app_metadata?{app_metadata:body.app_metadata}:{}),...(body.user_metadata?{user_metadata:body.user_metadata}:{})});return json(view(user));}
      if(method==='DELETE'){users.delete(m[1]);return json({});}
    }
    if(p==='/admin/generate_link'){
      const user=[...users.values()].find(x=>x.email===body.email);if(!user)return json({msg:'User not found'},404);
      const hashed=crypto.randomBytes(24).toString('hex');recovery.set(user.id,hashed); // one live recovery token per user, like GoTrue
      return json({...view(user),action_link:'x',email_otp:'123456',hashed_token:hashed,redirect_to:'',verification_type:'recovery'});
    }
    if(p==='/verify'){
      // Real GoTrue: a token_hash must come alone with its type.
      if(body.token_hash&&(body.email||body.phone))return json({code:400,error_code:'validation_failed',msg:'Only the token_hash and type should be provided'},400);
      const user=[...users.values()].find(x=>recovery.get(x.id)===body.token_hash);
      if(!user)return json({code:403,error_code:'otp_expired',msg:'Token has expired or is invalid'},403);
      recovery.delete(user.id);return json(session(user));
    }
    if(p==='/token'){
      const user=[...users.values()].find(x=>x.email===body.email&&x.password===body.password);
      return user?json(session(user)):json({error:'invalid_grant',error_description:'Invalid login credentials'},400);
    }
    if(p==='/user'){
      const token=String(o.headers?.Authorization||o.headers?.authorization||'').replace(/^Bearer\s+/i,'');
      const claims=JSON.parse(Buffer.from(token.split('.')[1]||'','base64url').toString()||'{}'),user=users.get(claims.sub);
      return user?json(view(user)):json({msg:'invalid'},401);
    }
    if(p==='/logout')return new Response(null,{status:204});
    return json({msg:`unhandled ${method} ${p}`},500);
  }
  return {users,emails,handle,session};
}
