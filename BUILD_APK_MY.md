# TIVO ONE — တရားဝင် Android APK ထုတ်နည်းနှင့် Chrome Search SEO လမ်းညွှန်

## ၁။ Android Studio မလိုဘဲ GitHub Actions မှ တရားဝင် APK ထုတ်နည်း
1. v25 ဖိုင်အားလုံးကို GitHub (`main` branch) သို့ Push တင်ပါ။
2. Browser တွင် `https://github.com/yarsa2509-cell/TIVO-ONE/actions` ကို ဖွင့်ပါ။
3. ဘယ်ဘက်စာရင်းမှ **Build Official TIVO ONE Android APK** ကို နှိပ်ပါ။
4. ညာဘက်ရှိ **Run workflow** ခလုတ်ကို နှိပ်ပြီး `version_name` (`25.0.0`) နှင့် `version_code` (`25`) ကို စစ်၍ **Run workflow** နှိပ်ပါ။
5. ၃–၅ မိနစ်ခန့် စောင့်ပြီး အစိမ်းရောင်အမှန်ခြစ် ပေါ်လာသည်နှင့် အောက်ဆုံး **Artifacts** အောက်ရှိ **TIVO-ONE-Official-APK** ကို နှိပ်၍ ဒေါင်းလုဒ်ဆွဲကာ Android ဖုန်းတွင် တိုက်ရိုက် Install လုပ်နိုင်ပါသည်။
6. ထွက်လာသော APK လင့်ခ်ကို Admin Console (`System -> In-App Update & APK Manager`) ထဲသို့ ထည့်ပေးလိုက်ပါက User ဖုန်းတိုင်းတွင် Update အသစ်တက်တိုင်း အလိုအလျောက် အသိပေးပေါ်လာမည်ဖြစ်သည်။

## ၂။ Chrome / Google တွင် "TIVO ONE" ဟု ရိုက်ရှာပါက ပေါ်လာစေရန်
1. `https://search.google.com/search-console` သို့ ဝင်ပြီး **URL prefix** နေရာတွင် `https://tivo-one.web.app/` ကို ထည့်ပါ။
2. **HTML tag** Verification Code ကို Copy ကူးပြီး `frontend/tivo-one.html` ထဲရှိ `<meta name="google-site-verification" content="">` ၏ `content=""` ထဲသို့ ထည့်၍ `firebase deploy --only hosting` ပြန်တင်ပြီး **Verify** နှိပ်ပါ။
3. Search Console ဘယ်ဘက် **Sitemaps** ထဲတွင် `sitemap.xml` ကို ထည့်၍ **Submit** နှိပ်ပါ။
