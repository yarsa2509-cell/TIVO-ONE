# TIVO ONE v14 — Deployment notes (မြန်မာ)

ဒီ bundle မှာ v14 UI/Features ကို မူလအတိုင်း ထိန်းသိမ်းထားပြီး NASA API ကို Backend-only proxy ဖြင့် ချိတ်ဆက်ထားသည်။ Firebase Hosting အတွက် `frontend/` ကို အသုံးပြုသည်။

## အရေးကြီး — ရှိပြီးသား Production Database ကို ထိန်းသိမ်းရန်

- `render.yaml` တွင် PostgreSQL database အသစ်ဖန်တီးမည့် `databases:` block မပါဝင်ပါ။
- Render ရှိ လက်ရှိ `tivo-one-api` service ၏ `DATABASE_URL` ကို မပြောင်းပါနှင့်။
- Blueprint ကို အသုံးပြုမည်ဆိုလျှင် service/environment diff ကို အရင်စစ်ပါ။ `DATABASE_URL` သည် လက်ရှိရှိပြီးသား Database connection ကိုသာ ဆက်သုံးရမည်။
- Database အသစ်ဖန်တီးခြင်း၊ Database URL အစားထိုးခြင်း၊ Database delete လုပ်ခြင်း မလုပ်ပါနှင့်။
- Backend startup တွင် `initDb()` သည် `CREATE TABLE IF NOT EXISTS` နှင့် `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` ကိုသာ အသုံးပြုသည်။ သို့သော် Production deploy မတိုင်မီ Database backup ရှိကြောင်း အတည်ပြုပါ။

## 1) Render Backend Environment

လက်ရှိ Render service ထဲရှိ Environment ကို ထိန်းသိမ်းပြီး အောက်ပါအချက်များကို စစ်ဆေးပါ။

- `DATABASE_URL`: ရှိပြီးသား Production PostgreSQL URL အတိုင်းထားပါ။ မပြောင်းပါနှင့်။
- `DATABASE_SSL=true`
- `CORS_ORIGINS`: `https://tivo-one.web.app,https://tivo-one.firebaseapp.com` နှင့် လိုအပ်ပါက အသုံးပြုမည့် Preview domain ကို ထည့်ပါ။
- `NASA_API_KEY`: NASA API Key အစစ်ကို Render Environment ထဲတွင်သာ ထည့်ပါ။ HTML, localStorage, GitHub သို့မဟုတ် Chat ထဲ မထည့်ပါနှင့်။
- အခြား Firebase, Admin, Resend, OTP secrets များကို ရှိပြီးသားတန်ဖိုးအတိုင်း ထိန်းသိမ်းပါ။

## 2) NASA Proxy behavior

- Browser က NASA API Key ကို မသိမ်းဆည်း၊ မပို့ပါ။
- `api.nasa.gov` အပါအဝင် allowlist host များကို Backend `/api/nasa/proxy` မှတစ်ဆင့်သာ ခေါ်သည်။
- NASA API Key မရှိလျှင် `/api/nasa/status` က `configured:false` ပြပြီး NASA API proxy က HTTP 503 ပြန်ပေးသည်။
- Proxy သည် HTTPS နှင့် exact hostname allowlist ကိုသာ ခွင့်ပြုသည်။ Browser ကပေးသော `api_key` ကို ဖယ်ရှားပြီး Server Environment key ကိုသာ အသုံးပြုသည်။

## 3) Deploy မတိုင်မီ စစ်ဆေးရန်

1. Render service ရှိ `DATABASE_URL` နှင့် အခြား secrets များ မပြောင်းကြောင်း Environment diff ကို စစ်ပါ။
2. Backend health: `/api/health` တွင် `database: connected` ဖြစ်ရမည်။
3. NASA status: `/api/nasa/status` တွင် `configured:true`, `mode:"server_key"` ဖြစ်ရမည်။
4. NASA APOD proxy ကို စမ်းပြီး JSON response ရရှိရမည်။
5. Firebase Hosting ကို Preview Channel တွင် အရင်တင်ပြီး Login, AI, Admin, NASA အားလုံး စမ်းသပ်ပါ။
6. စမ်းသပ်မှုအားလုံး အောင်မြင်ပြီးမှ Production deploy ကို ကိုယ်တိုင် အတည်ပြုပါ။

## 4) Firebase Hosting

`firebase.json` သည် `frontend/` ကို public folder အဖြစ် သုံးပြီး root route ကို `tivo-one.html` သို့ rewrite လုပ်ထားသည်။ Production မတင်မီ Firebase Hosting Preview Channel ဖြင့် စမ်းသပ်ပါ။

## Secret များ

Firebase Service Account JSON, PostgreSQL password/URL, NASA API Key, Resend API Key, Admin password/hash, OTP/JWT secrets များကို Chat, HTML, GitHub ထဲ မထည့်ပါနှင့်။ `backend/.env` ကို commit မလုပ်ပါနှင့်။

## 5) Preview Channel သတိပြုရန် — Production ကို သီးခြားမခွဲထားပါ

Firebase Hosting Preview Channel သည် Hosting ဖိုင်များကိုသာ သီးခြား URL ဖြင့် ပြသသည်။ ဒီ bundle ၏ frontend တွင် `TIVO_API_BASE` ကို လက်ရှိ Production Render API (`https://tivo-one.onrender.com`) သို့ သတ်မှတ်ထားသောကြောင့် Preview URL မှ Login၊ AI, Billing, Admin စသည့် API လုပ်ဆောင်ချက်များသည် Production Backend/Database ကိုပင် ခေါ်နိုင်သည်။ Preview Channel ကို staging backend/database ဟု မယူဆပါနှင့်။ Firebase ၏ Preview Channel သည် သီးခြား backend/database ကို အလိုအလျောက် မဖန်တီးပါ။

- Preview တွင် UI/static rendering ကိုသာ စစ်ဆေးပါ။
- Preview မှ Admin write action၊ credit ပြောင်းခြင်း၊ order approve/reject၊ billing config save၊ push notification၊ user suspend၊ AI knowledge/directive ပြင်ခြင်းတို့ကို မစမ်းပါနှင့်။
- End-to-end စမ်းသပ်မှုအတွက် သီးခြား Render staging service နှင့် သီးခြား staging PostgreSQL database လိုအပ်သည်။ မရှိသေးလျှင် Production ကို မထိဘဲ API mutation test မလုပ်ပါနှင့်။
- Preview သည် Production resource များကို ခေါ်နိုင်ကြောင်း Firebase ကလည်း သတိပေးထားသည်။ See: https://firebase.google.com/docs/hosting/test-preview-deploy

## 6) One-command local preflight

Project root မှာ အောက်ပါ command တစ်ခုကို run လုပ်ပါ။

```bash
node scripts/preflight.mjs
```

ဤစစ်ဆေးမှုသည် backend syntax, HTML inline JavaScript syntax, Firebase JSON, Render database resource မရှိခြင်း၊ `.env.example` variable coverage နှင့် bundle ထဲ local `.env` မပါခြင်းတို့ကို စစ်သည်။ Network, Firebase Authentication, Render Environment, NASA key validity သို့မဟုတ် Production database schema ကို မစစ်နိုင်ပါ။

## 7) npm audit warning

`npm install` တွင် moderate vulnerabilities တွေ့ပါက `npm audit` ဖြင့် အသေးစိတ်ကြည့်နိုင်သည်။ `npm audit fix --force` ကို မသုံးပါနှင့်။ Firebase Admin dependency tree ကို major version ပြောင်းစေနိုင်ပြီး regression test မရှိဘဲ production အတွက် မသင့်တော်ပါ။ `npm install` အတွင်း blocked install scripts warning သည် dependency lifecycle scripts မ run ခဲ့ကြောင်းသာ ဖော်ပြသည်။ လက်ရှိအဆင့်တွင် package script များကို အလွယ်တကူ approve မလုပ်ပါနှင့်။
