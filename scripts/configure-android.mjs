import fs from 'node:fs';
import path from 'node:path';

const VER_NAME = process.env.VER_NAME || '35.0.0';
const VER_CODE = parseInt(process.env.VER_CODE || '35', 10) || 35;

// 1. AndroidManifest.xml: permissions + tivoone://auth deep link
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
let manifest = fs.readFileSync(manifestPath, 'utf8');
const perms = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.CAMERA',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.VIBRATE',
  'android.permission.WAKE_LOCK'
];
const permLines = perms
  .filter((p) => !manifest.includes(p))
  .map((p) => `    <uses-permission android:name="${p}" />`)
  .join('\n');
if (permLines) {
  manifest = manifest.replace('<application', `${permLines}\n    <application`);
}

if (!manifest.includes('android:scheme="tivoone"')) {
  const deepLinkFilter = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="tivoone" android:host="auth" />
            </intent-filter>
        </activity>`;
  manifest = manifest.replace('</activity>', deepLinkFilter);
}
fs.writeFileSync(manifestPath, manifest);

// 2. app/build.gradle: version + Chrome Custom Tabs + WorkManager for 24/7 background notifications
const gradlePath = 'android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${VER_CODE}`);
gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${VER_NAME}"`);
if (!gradle.includes('androidx.browser:browser')) {
  gradle = gradle.replace(
    /dependencies\s*\{/,
    'dependencies {\n    implementation "androidx.browser:browser:1.7.0"'
  );
}
if (!gradle.includes('androidx.work:work-runtime')) {
  gradle = gradle.replace(
    /dependencies\s*\{/,
    'dependencies {\n    implementation "androidx.work:work-runtime:2.9.0"'
  );
}
fs.writeFileSync(gradlePath, gradle);

// 3. Create crisp monochrome vector notification small icon (required by Android 8-15 status bar!)
const notifIconDir = 'android/app/src/main/res/drawable';
fs.mkdirSync(notifIconDir, { recursive: true });
const notifIconXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFF"
        android:pathData="M12,2 L13.8,8.8 L16.8,7.6 C19.5,6.6 22,8.8 22,12 C22,15.2 19.5,17.4 16.8,16.4 L13.8,15.2 L12,22 L10.2,15.2 L7.2,16.4 C4.5,17.4 2,15.2 2,12 C2,8.8 4.5,6.6 7.2,7.6 L10.2,8.8 Z M6.8,9.8 C5.3,9.8 4.2,10.8 4.2,12 C4.2,13.2 5.3,14.2 6.8,14.2 C8.1,14.2 9.4,13.1 10.4,12 C9.4,10.9 8.1,9.8 6.8,9.8 Z M17.2,9.8 C15.9,9.8 14.6,10.9 13.6,12 C14.6,13.1 15.9,14.2 17.2,14.2 C18.7,14.2 19.8,13.2 19.8,12 C19.8,10.8 18.7,9.8 17.2,9.8 Z" />
</vector>
`;
fs.writeFileSync(path.join(notifIconDir, 'ic_tivo_notif.xml'), notifIconXml);

// 4. Create TivoBackgroundSyncWorker.java (Posts REAL Android System Shade Notifications even when App is closed!)
const javaDir = 'android/app/src/main/java/com/tivoone/app';
fs.mkdirSync(javaDir, { recursive: true });

const workerJava = `package com.tivoone.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONArray;
import org.json.JSONObject;

public class TivoBackgroundSyncWorker extends Worker {
    public static final String CHANNEL_GENERAL = "tivo_one_alerts_v2";
    public static final String CHANNEL_NEWS = "tivo_one_news_v2";
    private static final String PREFS = "tivo_bg_notif_prefs";
    private static final String FEED_URL = "https://tivo-one.onrender.com/api/notifications/public-feed";

    public TivoBackgroundSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        try {
            ensureChannels(ctx);
            URL url = new URL(FEED_URL);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", "TIVO-ONE-Android/32.0");
            if (conn.getResponseCode() != 200) {
                conn.disconnect();
                return Result.success();
            }
            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();
            conn.disconnect();

            JSONObject json = new JSONObject(sb.toString());
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);

            // 1. Check Official Admin Broadcasts
            JSONArray broadcasts = json.optJSONArray("broadcasts");
            if (broadcasts != null && broadcasts.length() > 0) {
                int lastId = sp.getInt("last_broadcast_id", 0);
                JSONObject top = broadcasts.getJSONObject(0);
                int topId = top.optInt("id", 0);
                if (lastId == 0 && topId > 0) {
                    sp.edit().putInt("last_broadcast_id", topId).apply();
                } else if (topId > lastId) {
                    sp.edit().putInt("last_broadcast_id", topId).apply();
                    postSystemNotification(
                            ctx,
                            top.optString("title", "TIVO ONE Official Notice"),
                            top.optString("body", ""),
                            CHANNEL_GENERAL,
                            "Official Notice",
                            "ai"
                    );
                }
            }

            // 2. Check Breaking Global / Myanmar / Social News
            JSONArray newsArr = json.optJSONArray("news");
            if (newsArr != null && newsArr.length() > 0) {
                String lastSig = sp.getString("last_news_id", "");
                JSONObject first = newsArr.getJSONObject(0);
                String curId = first.optString("id", first.optString("title", ""));
                if (lastSig.isEmpty()) {
                    sp.edit().putString("last_news_id", curId).apply();
                } else if (!curId.isEmpty() && !curId.equals(lastSig)) {
                    sp.edit().putString("last_news_id", curId).apply();
                    String source = first.optString("source", "World News");
                    String title = first.optString("title", "Breaking News");
                    String body = first.optString("body", source);
                    postSystemNotification(
                            ctx,
                            title,
                            body,
                            CHANNEL_NEWS,
                            source + " • Breaking News",
                            "news"
                    );
                }
            }
        } catch (Exception ignored) {}
        return Result.success();
    }

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            NotificationChannel general = new NotificationChannel(CHANNEL_GENERAL, "TIVO ONE Official Alerts", NotificationManager.IMPORTANCE_HIGH);
            general.setDescription("Admin announcements, support replies, and app updates");
            general.enableVibration(true);
            general.enableLights(true);
            general.setLightColor(Color.rgb(37, 99, 235));
            general.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(general);

            NotificationChannel news = new NotificationChannel(CHANNEL_NEWS, "TIVO ONE Breaking News", NotificationManager.IMPORTANCE_HIGH);
            news.setDescription("Real-time global, Myanmar, and social media breaking news");
            news.enableVibration(true);
            news.enableLights(true);
            news.setLightColor(Color.rgb(59, 130, 246));
            news.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(news);
        }
    }

    public static boolean postSystemNotification(Context ctx, String title, String body, String channelId, String subText, String targetTab) {
        try {
            ensureChannels(ctx);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return false;
            Intent intent = new Intent(ctx, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            if (targetTab != null && !targetTab.isEmpty()) {
                intent.putExtra("tivo_open_tab", targetTab);
            }
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
            PendingIntent pi = PendingIntent.getActivity(ctx, (int) (System.currentTimeMillis() & 0xffff), intent, flags);

            int smallIconId = ctx.getResources().getIdentifier("ic_tivo_notif", "drawable", ctx.getPackageName());
            if (smallIconId == 0) smallIconId = ctx.getApplicationInfo().icon;

            Bitmap largeBmp = null;
            try {
                int launchId = ctx.getResources().getIdentifier("ic_launcher", "mipmap", ctx.getPackageName());
                if (launchId != 0) largeBmp = BitmapFactory.decodeResource(ctx.getResources(), launchId);
            } catch (Exception ignored) {}

            String safeTitle = (title != null && !title.isEmpty()) ? title : "TIVO ONE";
            String safeBody = (body != null) ? body : "";

            NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channelId)
                    .setSmallIcon(smallIconId)
                    .setColor(Color.rgb(37, 99, 235))
                    .setContentTitle(safeTitle)
                    .setContentText(safeBody)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody).setBigContentTitle(safeTitle))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setDefaults(NotificationCompat.DEFAULT_ALL)
                    .setShowWhen(true)
                    .setWhen(System.currentTimeMillis())
                    .setAutoCancel(true)
                    .setContentIntent(pi);

            if (subText != null && !subText.isEmpty()) {
                b.setSubText(subText);
            }
            if (largeBmp != null) {
                b.setLargeIcon(largeBmp);
            }
            nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), b.build());
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
`;
fs.writeFileSync(path.join(javaDir, 'TivoBackgroundSyncWorker.java'), workerJava);

// 5. Configure MainActivity.java (WorkManager scheduler + Rich Notification Bridge + Chrome Custom Tabs Google Login)
const mainActPath = path.join(javaDir, 'MainActivity.java');
const mainActJava = `package com.tivoone.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int REQ_PERMS = 3201;

    private String pendingAuthCode = "";
    private String pendingAuthNonce = "";
    private String pendingOpenTab = "";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        TivoBackgroundSyncWorker.ensureChannels(this);
        requestEssentialPermissions();
        scheduleBackgroundNotifications();
        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                WebSettings ws = webView.getSettings();
                ws.setDomStorageEnabled(true);
                ws.setJavaScriptEnabled(true);
                ws.setJavaScriptCanOpenWindowsAutomatically(true);
                ws.setMediaPlaybackRequiresUserGesture(false);
                ws.setGeolocationEnabled(true);
                CookieManager cm = CookieManager.getInstance();
                cm.setAcceptCookie(true);
                cm.setAcceptThirdPartyCookies(webView, true);
                webView.addJavascriptInterface(new TivoNativeBridge(this), "TivoAndroidNative");
                webView.setWebChromeClient(new WebChromeClient() {
                    @Override
                    public void onPermissionRequest(final PermissionRequest request) {
                        runOnUiThread(() -> {
                            try {
                                request.grant(request.getResources());
                            } catch (Exception ignored) {}
                        });
                    }
                    @Override
                    public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                        callback.invoke(origin, true, false);
                    }
                });
            }
        } catch (Exception ignored) {}
        handleIncomingIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        deliverPendingAuthToWeb();
        deliverPendingTabToWeb();
    }

    private void scheduleBackgroundNotifications() {
        try {
            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build();
            PeriodicWorkRequest req = new PeriodicWorkRequest.Builder(
                    TivoBackgroundSyncWorker.class, 15, TimeUnit.MINUTES)
                    .setConstraints(constraints)
                    .build();
            WorkManager.getInstance(this).enqueueUniquePeriodicWork(
                    "tivo_one_bg_notifs",
                    ExistingPeriodicWorkPolicy.UPDATE,
                    req
            );
        } catch (Exception ignored) {}
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null) return;
        String tab = intent.getStringExtra("tivo_open_tab");
        if (tab != null && !tab.isEmpty()) {
            pendingOpenTab = tab;
            deliverPendingTabToWeb();
        }
        Uri data = intent.getData();
        if (data == null) return;
        if ("tivoone".equalsIgnoreCase(data.getScheme()) && "auth".equalsIgnoreCase(data.getHost())) {
            String code = data.getQueryParameter("code");
            String nonce = data.getQueryParameter("nonce");
            if (code != null && !code.isEmpty() && nonce != null && !nonce.isEmpty()) {
                pendingAuthCode = code;
                pendingAuthNonce = nonce;
                deliverPendingAuthToWeb();
            }
        }
    }

    private void deliverPendingTabToWeb() {
        final String tab = pendingOpenTab;
        if (tab == null || tab.isEmpty()) return;
        runOnUiThread(() -> {
            try {
                WebView webView = getBridge().getWebView();
                if (webView != null) {
                    String js = "if(typeof switchScreen==='function'){switchScreen(" + JSONObject.quote(tab) + ");}";
                    webView.evaluateJavascript(js, null);
                    pendingOpenTab = "";
                }
            } catch (Exception ignored) {}
        });
    }

    private void deliverPendingAuthToWeb() {
        final String code = pendingAuthCode;
        final String nonce = pendingAuthNonce;
        if (code == null || code.isEmpty() || nonce == null || nonce.isEmpty()) return;
        runOnUiThread(() -> {
            try {
                WebView webView = getBridge().getWebView();
                if (webView != null) {
                    String js = "if(typeof window.onTivoApkGoogleAuthCallback==='function'){window.onTivoApkGoogleAuthCallback("
                            + JSONObject.quote(code) + "," + JSONObject.quote(nonce) + ");}";
                    webView.evaluateJavascript(js, null);
                }
            } catch (Exception ignored) {}
        });
    }

    private void openInChromeCustomTab(String url) {
        runOnUiThread(() -> {
            try {
                Uri uri = Uri.parse(url);
                CustomTabsIntent.Builder builder = new CustomTabsIntent.Builder();
                builder.setShowTitle(true);
                CustomTabsIntent customTabsIntent = builder.build();
                try {
                    getPackageManager().getPackageInfo("com.android.chrome", 0);
                    customTabsIntent.intent.setPackage("com.android.chrome");
                } catch (Exception ignored) {}
                customTabsIntent.launchUrl(MainActivity.this, uri);
            } catch (Exception e) {
                try {
                    Intent fallback = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    startActivity(fallback);
                } catch (Exception ignored) {}
            }
        });
    }

    private void requestEssentialPermissions() {
        List<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO);
        }
        if (!needed.isEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), REQ_PERMS);
        }
    }

    public class TivoNativeBridge {
        private final Context ctx;
        TivoNativeBridge(Context c) { this.ctx = c; }

        @JavascriptInterface
        public boolean startGoogleSignIn(String authUrl) {
            if (authUrl == null || !authUrl.startsWith("https://")) return false;
            openInChromeCustomTab(authUrl);
            return true;
        }

        @JavascriptInterface
        public String consumePendingAuth() {
            try {
                if (pendingAuthCode == null || pendingAuthCode.isEmpty()) return "";
                JSONObject obj = new JSONObject();
                obj.put("code", pendingAuthCode);
                obj.put("nonce", pendingAuthNonce);
                pendingAuthCode = "";
                pendingAuthNonce = "";
                return obj.toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean isNotificationGranted() {
            if (Build.VERSION.SDK_INT >= 33) {
                return ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                        && NotificationManagerCompat.from(ctx).areNotificationsEnabled();
            }
            return NotificationManagerCompat.from(ctx).areNotificationsEnabled();
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    ActivityCompat.requestPermissions(MainActivity.this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_PERMS);
                }
            });
        }

        @JavascriptInterface
        public void triggerBackgroundSyncNow() {
            try {
                OneTimeWorkRequest once = new OneTimeWorkRequest.Builder(TivoBackgroundSyncWorker.class).build();
                WorkManager.getInstance(ctx).enqueue(once);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public boolean showNotification(String title, String body, String channelKey) {
            return showNotificationRich(title, body, channelKey, "", "news".equalsIgnoreCase(channelKey) ? "news" : "ai");
        }

        @JavascriptInterface
        public boolean showNotificationRich(String title, String body, String channelKey, String subText, String targetTab) {
            String ch = "news".equalsIgnoreCase(channelKey)
                    ? TivoBackgroundSyncWorker.CHANNEL_NEWS
                    : TivoBackgroundSyncWorker.CHANNEL_GENERAL;
            String safeSub = (subText != null && !subText.isEmpty())
                    ? subText
                    : ("news".equalsIgnoreCase(channelKey) ? "Breaking News" : "Official Notice");
            return TivoBackgroundSyncWorker.postSystemNotification(ctx, title, body, ch, safeSub, targetTab);
        }
    }
}
`;
fs.writeFileSync(mainActPath, mainActJava);

// 6. Install EXACT REAL TIVO ONE LOGO across ALL Android launcher densities (ZERO white background!)
const legacySrc = fs.existsSync('frontend/app-logo-android.png') ? 'frontend/app-logo-android.png' : 'frontend/app-logo.png';
const fgSrc = fs.existsSync('frontend/app-logo-adaptive-fg.png') ? 'frontend/app-logo-adaptive-fg.png' : legacySrc;

for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
  const dir = `android/app/src/main/res/mipmap-${density}`;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith('ic_launcher') && f.endsWith('.webp')) {
        fs.unlinkSync(path.join(dir, f));
      }
    }
    fs.copyFileSync(legacySrc, path.join(dir, 'ic_launcher.png'));
    fs.copyFileSync(legacySrc, path.join(dir, 'ic_launcher_round.png'));
    fs.copyFileSync(fgSrc, path.join(dir, 'ic_launcher_foreground.png'));
  }
}

const bgXmlPath = 'android/app/src/main/res/values/ic_launcher_background.xml';
fs.mkdirSync(path.dirname(bgXmlPath), { recursive: true });
fs.writeFileSync(bgXmlPath, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#000000</color>\n</resources>\n`);

const drawBgPath = 'android/app/src/main/res/drawable/ic_launcher_background.xml';
if (fs.existsSync(drawBgPath)) {
  fs.writeFileSync(drawBgPath, `<?xml version="1.0" encoding="utf-8"?>\n<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">\n    <solid android:color="#000000" />\n</shape>\n`);
}
const drawV24Fg = 'android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml';
if (fs.existsSync(drawV24Fg)) {
  fs.unlinkSync(drawV24Fg);
}

const stylesPath = 'android/app/src/main/res/values/styles.xml';
if (fs.existsSync(stylesPath)) {
  let st = fs.readFileSync(stylesPath, 'utf8');
  st = st.replace(/#FFFFFF/gi, '#000000');
  fs.writeFileSync(stylesPath, st);
}

console.log(`Configured Official TIVO ONE Android v${VER_NAME} (${VER_CODE}) with 24/7 WorkManager Background Notifications, Monochrome Status Icon, Chrome Custom Tabs & Zero-White Logo.`);


// 7. Auto-Wire Instant Native Firebase Cloud Messaging (FCM) if android/app/google-services.json exists!
const gsJsonPath = 'android/app/google-services.json';
if (fs.existsSync(gsJsonPath)) {
  const rootGradlePath = 'android/build.gradle';
  if (fs.existsSync(rootGradlePath)) {
    let rGradle = fs.readFileSync(rootGradlePath, 'utf8');
    if (!rGradle.includes('com.google.gms:google-services')) {
      rGradle = rGradle.replace(
        /dependencies\s*\{/,
        'dependencies {\n        classpath "com.google.gms:google-services:4.4.2"'
      );
      fs.writeFileSync(rootGradlePath, rGradle);
    }
  }
  let appG = fs.readFileSync(gradlePath, 'utf8');
  if (!appG.includes('firebase-messaging')) {
    appG = appG.replace(
      /dependencies\s*\{/,
      'dependencies {\n    implementation "com.google.firebase:firebase-messaging:24.0.3"'
    );
  }
  if (!appG.includes("com.google.gms.google-services")) {
    appG += '\napply plugin: "com.google.gms.google-services"\n';
  }
  fs.writeFileSync(gradlePath, appG);

  const fcmServiceJava = `package com.tivoone.app;

import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public class TivoFirebaseMessagingService extends FirebaseMessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage msg) {
        super.onMessageReceived(msg);
        String title = msg.getNotification() != null && msg.getNotification().getTitle() != null
                ? msg.getNotification().getTitle()
                : (msg.getData().get("title") != null ? msg.getData().get("title") : "TIVO ONE");
        String body = msg.getNotification() != null && msg.getNotification().getBody() != null
                ? msg.getNotification().getBody()
                : (msg.getData().get("body") != null ? msg.getData().get("body") : "");
        String type = msg.getData().get("type") != null ? msg.getData().get("type") : "general";
        String ch = "news".equalsIgnoreCase(type)
                ? TivoBackgroundSyncWorker.CHANNEL_NEWS
                : TivoBackgroundSyncWorker.CHANNEL_GENERAL;
        String sub = "news".equalsIgnoreCase(type) ? "Breaking News" : "Instant Official Alert";
        TivoBackgroundSyncWorker.postSystemNotification(getApplicationContext(), title, body, ch, sub, "news".equalsIgnoreCase(type) ? "news" : "ai");
    }
}
`;
  fs.writeFileSync(path.join(javaDir, 'TivoFirebaseMessagingService.java'), fcmServiceJava);

  let man2 = fs.readFileSync(manifestPath, 'utf8');
  if (!man2.includes('TivoFirebaseMessagingService')) {
    const svcXml = `
        <service
            android:name=".TivoFirebaseMessagingService"
            android:exported="false">
            <intent-filter>
                <action android:name="com.google.firebase.MESSAGING_EVENT" />
            </intent-filter>
        </service>
    </application>`;
    man2 = man2.replace('</application>', svcXml);
    fs.writeFileSync(manifestPath, man2);
  }
  console.log('Enabled Instant Native FCM (TivoFirebaseMessagingService) via google-services.json!');
}
