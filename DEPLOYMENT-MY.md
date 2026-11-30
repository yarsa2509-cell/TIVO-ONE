# TIVO ONE — Deployment setup (မြန်မာ)

ဒီ bundle မှာ Firebase Hosting နဲ့ Render API အတွက် deployment config ကို ကြိုတင်ထည့်ထားပါတယ်။ UI markup/design ကို မပြောင်းထားပါ။

## လက်ရှိအခြေအနေ
- Firebase Web App config ထည့်ပြီးသား။
- Firebase Google provider ကို Console မှာ Enabled လုပ်ပြီးသား။
- Frontend က Firebase Google/Email sign-in ပြီးနောက် `/api/auth/me` ကို ခေါ်ရန် ပြင်ဆင်ထားသည်။
- Backend က Firebase Admin ID token စစ်ပြီး PostgreSQL ထဲမှာ Firebase UID တစ်ခုလျှင် user row တစ်ခုသာ ထားသည်။
- Hosting/Backend ကို အကောင့်ပိုင်ရှင်၏ ခွင့်ပြုချက်မရှိဘဲ ဒီဖိုင်ကနေ deploy မလုပ်နိုင်ပါ။

## 1) GitHub ထဲတင်ရန်
Project folder `TIVO_ONE_PRODUCTION_STARTER` အတွင်းရှိ ဖိုင်အားလုံးကို GitHub repository root သို့ upload/push လုပ်ပါ။ `backend/.env` သို့မဟုတ် service-account JSON ကို မတင်ပါနှင့်။

## 2) Backend + PostgreSQL (Render)
1. Render Dashboard မှ **New → Blueprint** ကိုရွေးပြီး repository ကိုချိတ်ပါ။
2. Repository root ထဲက `render.yaml` ကို Render ကဖတ်ပြီး API service နဲ့ PostgreSQL database ကို ပြင်ဆင်ပေးမည်။
3. Blueprint setup က တောင်းသော secret values ဖြည့်ပါ။
   - `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase Console → Project settings → Service accounts → Generate new private key မှ ရသော JSON တစ်ခုလုံး (server secret ဖြစ်၍ ဒီ Chat သို့ မပို့ပါနှင့်)။
   - `RESEND_API_KEY`: Resend API key။
   - `OTP_FROM_EMAIL`: Resend မှ verify လုပ်ထားသော sender ဥပမာ `TIVO ONE <verify@your-domain.com>`။
   - `ADMIN_PASSWORD_HASH`: bcrypt hash; မူရင်း password ကို မသုံးပါနှင့်။
4. Deploy ပြီး Render ကပေးသော API URL ကို မှတ်ထားပါ။ `https://...onrender.com` ပုံစံဖြစ်မည်။
5. API health စစ်ရန် `https://YOUR-API-URL/api/health` ကိုဖွင့်ပါ။ `database: connected` ပြရမည်။

## 3) Frontend ကို Backend နဲ့ ချိတ်ရန်
`frontend/tivo-one.html` ထဲက အောက်ပါတန်ဖိုးကို Render API URL အမှန်ဖြင့် အစားထိုးပါ။

```js
window.TIVO_API_BASE = window.TIVO_API_BASE || 'https://YOUR-RENDER-SERVICE.onrender.com';
```

ပြီးလျှင် ပြောင်းထားသောဖိုင်ကို GitHub သို့ push လုပ်ပါ။

## 4) Firebase Hosting
Project root မှ Firebase CLI login ပြီးနောက် `firebase deploy --only hosting` ကို run လုပ်ပါ။ `firebase.json` က `frontend/` ကို public folder အဖြစ် သုံးပြီး root URL ကို `tivo-one.html` သို့ route လုပ်ထားသည်။

## အရေးကြီးသော ကန့်သတ်ချက်
Render Free PostgreSQL သည် စမ်းသပ်ရန်သာဖြစ်ပြီး 30 ရက်အကြာ expire/delete ဖြစ်နိုင်သည်။ Production user data မထည့်မီ paid persistent database plan သို့ upgrade လုပ်ပါ။ Render free web service သည် idle ဖြစ်လျှင် sleep လုပ်နိုင်သည်။

## မပို့သင့်သော Secret များ
Firebase Service Account JSON, Resend API key, database password, admin password, OTP secret, JWT secret များကို Chat, HTML, GitHub ထဲ မထည့်ပါနှင့်။
