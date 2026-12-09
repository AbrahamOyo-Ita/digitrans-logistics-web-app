import {logger} from './logger.js';
import {createRequestLoggingMiddleware} from './request-logging.js';
import {getAllowedOrigins,validateRuntimeConfig} from './config.js';
import {refreshExpiredSession} from './auth.js';
import {assertApplicationReady} from './readiness.js';
import {createApp,bodyParser,corsMiddleware,securityHeaders} from './native-http.js';
import {distributedRateLimit} from './distributed-rate-limit.js';
import authRouter from './routes/auth.js';
import customerRouter from './routes/customer.js';
import riderRouter from './routes/rider.js';
import vendorRouter from './routes/vendor.js';
import operationsRouter from './routes/operations.js';
import financeRouter from './routes/finance.js';
import investmentsRouter from './routes/investments.js';
import contentRouter from './routes/content.js';
import commonRouter from './routes/common.js';
import filesRouter from './routes/files.js';
import paymentsRouter from './routes/payments.js';

const app=createApp();
const isProduction=process.env.NODE_ENV==='production';
validateRuntimeConfig();
const allowedOrigins=getAllowedOrigins();
const proxySetting=String(process.env.TRUST_PROXY??'1').trim().toLowerCase();
const trustProxy=proxySetting==='false'?false:/^\d+$/.test(proxySetting)?Number(proxySetting):proxySetting.includes(',')?proxySetting.split(',').map(value=>value.trim()):proxySetting;
app.disable('x-powered-by');
app.set('trust proxy',trustProxy);
app.use(createRequestLoggingMiddleware({logger}));
app.use(corsMiddleware({allowedOrigins,isProduction}));
app.use(securityHeaders({isProduction}));
app.use(bodyParser());

let readiness;
let ready=false;
app.use(async(_req,_res,next)=>{
  if(ready)return next();
  try{
    readiness??=assertApplicationReady();
    await readiness;
    ready=true;
    next();
  }catch(error){
    readiness=null;
    error.status=503;
    next(error);
  }
});

app.use('/api',refreshExpiredSession);
app.use('/api',(req,res,next)=>{res.setHeader('Cache-Control','no-store');next();});
const authLimit=distributedRateLimit({name:"auth",windowMs:15*60*1000,limit:5,keyGenerator:req=>`${req.ip}:${String(req.body?.identifier||req.body?.email||'').trim().toLowerCase()}`,message:{error:'Too many authentication attempts. Please wait 15 minutes and try again.'}});
const publicContactLimit=distributedRateLimit({name:"public-contact",windowMs:15*60*1000,limit:5,message:{error:'Too many enquiries. Please try again later.'}});
const publicTrackingLimit=distributedRateLimit({name:"public-tracking",windowMs:60*1000,limit:60,message:{error:'Too many tracking lookups. Please try again shortly.'}});
const paymentStartLimit=distributedRateLimit({name:"payment-start",windowMs:60*1000,limit:10,message:{error:'Too many payment attempts. Please wait a minute.'}});
const paymentVerifyLimit=distributedRateLimit({name:"payment-verify",windowMs:60*1000,limit:30,message:{error:'Too many payment checks. Please wait a minute.'}});
const paymentRefundLimit=distributedRateLimit({name:"payment-refund",windowMs:60*1000,limit:5,message:{error:'Too many refund requests. Please wait a minute.'}});
const paymentWebhookLimit=distributedRateLimit({name:"payment-webhook",windowMs:60*1000,limit:300,message:{error:'Webhook rate limit reached.'}});
const authTokenLimit=distributedRateLimit({name:"auth-token",windowMs:15*60*1000,limit:10,message:{error:"Too many attempts. Please wait 15 minutes and try again."}});
const passwordChangeLimit=distributedRateLimit({name:"password-change",windowMs:15*60*1000,limit:5,message:{error:"Too many password attempts. Please wait 15 minutes and try again."}});
const uploadLimit=distributedRateLimit({name:"upload",windowMs:60*60*1000,limit:30,message:{error:"Too many uploads. Please try again later."}});
const quoteLimit=distributedRateLimit({name:"pricing-quote",windowMs:60*1000,limit:60,message:{error:"Too many price checks. Please wait a minute."}});
app.use('/api/auth/login',authLimit);
app.use('/api/auth/register',authLimit);
app.use('/api/auth/forgot-password',authLimit);
app.use('/api/auth/resend-verification',authLimit);
app.use(["/api/auth/reset-password","/api/auth/verify-email","/api/auth/accept-admin-invite"],authTokenLimit);
app.use("/api/auth/change-password",passwordChangeLimit);
app.use("/api/auth/profile/photo",(req,res,next)=>req.method==="POST"?uploadLimit(req,res,next):next());
app.use("/api/pricing/quote",quoteLimit);
app.use('/api/public/contact',publicContactLimit);
app.use(['/api/track','/api/waybills/track'],publicTrackingLimit);
app.use('/api/payments/initiate',paymentStartLimit);
app.use('/api/payments/verify',paymentVerifyLimit);
app.use('/api/payments/reconcile',paymentRefundLimit);
app.use('/api/payments/paystack/webhook',paymentWebhookLimit);
app.use('/api/payments', (req,res,next)=>req.path.endsWith('/refund')?paymentRefundLimit(req,res,next):next());
app.get('/api/health',(_req,res)=>res.json({status:'ok',service:'DigiTrans Logistics',time:new Date().toISOString()}));
app.use('/api/auth',authRouter);
app.use('/api',customerRouter);
app.use('/api',riderRouter);
app.use('/api',vendorRouter);
app.use('/api',operationsRouter);
app.use('/api',financeRouter);
app.use('/api',investmentsRouter);
app.use('/api',contentRouter);
app.use('/api',commonRouter);
app.use('/api',filesRouter);
app.use('/api',paymentsRouter);
app.use('/api',(req,res)=>res.status(404).json({error:'API endpoint not found.'}));
app.use((err,req,res,_next)=>{
  const status=Number(err?.status)||500;
  const fields={requestId:req.requestId||null,method:req.method,path:req.path,statusCode:status,error:err};
  if(status>=500)logger.error('http.error',fields); else if(status>=400)logger.warn('http.error',fields);
  if(res.headersSent)return;
  res.status(status).json({error:status>=500?'Something went wrong. Please try again.':(err.message||'Request failed.')});
});

export default app;
