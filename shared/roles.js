export const APP_ROLES=Object.freeze([
  'customer','student','rider','vendor','investor',
  'ops_officer','rider_manager','vendor_manager','finance_officer','investment_manager','super_admin',
]);

export const ADMIN_ROLE_IDS=Object.freeze(['ops_officer','rider_manager','vendor_manager','finance_officer','investment_manager','super_admin']);
export const ADMIN_ROLE_LABELS=Object.freeze({
 ops_officer:'Operations Officer',rider_manager:'Rider Manager',vendor_manager:'Vendor Manager',
 finance_officer:'Finance Officer',investment_manager:'Investment Manager',super_admin:'Super Administrator',
});
// Only these positions use an authenticator app at sign-in; other staff use their password.
export const MFA_REQUIRED_ROLE_IDS=Object.freeze(['super_admin','finance_officer']);
export const PUBLIC_SIGNUP_ROLES=Object.freeze(['customer','student','rider','vendor','investor']);

export const ROLE_HOME=Object.freeze({
  customer:'/customer',student:'/customer',rider:'/rider',vendor:'/vendor',investor:'/investor',
  ops_officer:'/ops',rider_manager:'/ops',vendor_manager:'/ops',finance_officer:'/ops',investment_manager:'/ops',super_admin:'/ops',
});

export const ROLE_PREFIX=ROLE_HOME;

export function getRoleHome(role){return ROLE_HOME[role]||'/';}

export function isSupportedRole(role){return APP_ROLES.includes(role);}

export function isWorkspacePath(path){
 return path==='/workspace'||['/customer','/rider','/vendor','/investor','/ops'].some(prefix=>path===prefix||path.startsWith(`${prefix}/`));
}
