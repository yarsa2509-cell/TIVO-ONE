import fs from 'node:fs';
import path from 'node:path';

const VER_NAME = process.env.VER_NAME || '40.0.0';
const VER_CODE = parseInt(process.env.VER_CODE || '40', 10) || 40;

// 0. Auto-detect Google Web Client ID (for Native In-App Google Account Chooser Dialog!)
let webClientId = String(process.env.GOOGLE_WEB_CLIENT_ID || '').trim();
if (!webClientId && fs.existsSync('android/app/google-services.json')) {
  try {
    const gs = JSON.parse(fs.readFileSync('android/app/google-services.json', 'utf8'));
    const clients = Array.isArray(gs.client) ? gs.client : [];
    for (const c of clients) {
      const oauths = Array.isArray(c.oauth_client) ? c.oauth_client : [];
      const webO = oauths.find((o) => o && o.client_type === 3 && o.client_id);
      if (webO) { webClientId = String(webO.client_id).trim(); break; }
    }
  } catch (_) {}
}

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

// 2. app/build.gradle: version + Chrome Custom Tabs + WorkManager + Android Credential Manager (Native Google Account Picker!)
const gradlePath = 'android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${VER_CODE}`);
gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${VER_NAME}"`);
const extraDeps = [
  'implementation "androidx.browser:browser:1.7.0"',
  'implementation "androidx.work:work-runtime:2.9.0"',
  'implementation "androidx.credentials:credentials:1.3.0"',
  'implementation "androidx.credentials:credentials-play-services-auth:1.3.0"',
  'implementation "com.google.android.libraries.identity.googleid:googleid:1.1.1"'
];
for (const dep of extraDeps) {
  const key = dep.split(':')[1];
  if (!gradle.includes(key)) {
    gradle = gradle.replace(/dependencies\s*\{/, `dependencies {\n    ${dep}`);
  }
}
fs.writeFileSync(gradlePath, gradle);

// 2b. Save tivo_google_web_client_id string resource
const tivoCfgResPath = 'android/app/src/main/res/values/tivo_config.xml';
fs.mkdirSync(path.dirname(tivoCfgResPath), { recursive: true });
const escXml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
fs.writeFileSync(tivoCfgResPath, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <string name="tivo_google_web_client_id">${escXml(webClientId)}</string>\n</resources>\n`);

// 3. Monochrome Vector Status Bar Icon + REAL Full-Color Circular PNG for Left Notification Avatar
const notifIconDir = 'android/app/src/main/res/drawable';
const nodpiDir = 'android/app/src/main/res/drawable-nodpi';
fs.mkdirSync(notifIconDir, { recursive: true });
fs.mkdirSync(nodpiDir, { recursive: true });

const notifIconXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFF"
        android:pathData="M12,1.8 L14.2,8.3 L17.1,7.1 C20.1,5.9 22.8,8.4 22.8,12 C22.8,15.6 20.1,18.1 17.1,16.9 L14.2,15.7 L12,22.2 L9.8,15.7 L6.9,16.9 C3.9,18.1 1.2,15.6 1.2,12 C1.2,8.4 3.9,5.9 6.9,7.1 L9.8,8.3 Z M6.6,9.7 C5.1,9.7 4.0,10.7 4.0,12 C4.0,13.3 5.1,14.3 6.6,14.3 C7.9,14.3 9.1,13.2 10.1,12 C9.1,10.8 7.9,9.7 6.6,9.7 Z M17.4,9.7 C16.1,9.7 14.9,10.8 13.9,12 C14.9,13.2 16.1,14.3 17.4,14.3 C18.9,14.3 20.0,13.3 20.0,12 C20.0,10.7 18.9,9.7 17.4,9.7 Z" />
</vector>
`;
fs.writeFileSync(path.join(notifIconDir, 'ic_tivo_notif.xml'), notifIconXml);

const notifLargeSrc = fs.existsSync('frontend/tivo-notif-large.png') ? 'frontend/tivo-notif-large.png' : 'frontend/app-logo.png';
fs.copyFileSync(notifLargeSrc, path.join(nodpiDir, 'tivo_notif_large.png'));

// 4. Unified 24/7 Background Sync Worker (PERMANENT ONCE-ONLY DEDUP + REAL LEFT CIRCULAR LOGO + OFFICIAL TITLES)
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
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.graphics.drawable.IconCompat;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import org.json.JSONArray;
import org.json.JSONObject;

public class TivoBackgroundSyncWorker extends Worker {
    public static final String CHANNEL_UNIFIED = "tivo_one_all_alerts_v7";
    public static final String CHANNEL_NEWS = "tivo_one_news_v7";
    public static final String PREFS = "tivo_bg_notif_prefs";
    public static final String KEY_MASTER_ENABLED = "master_notif_enabled";
    public static final String KEY_UID = "bg_uid";
    public static final String KEY_SIG = "bg_sig";
    private static final String FEED_URL = "https://tivo-one.onrender.com/api/notifications/public-feed";

    public TivoBackgroundSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    public static boolean isMasterEnabled(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getBoolean(KEY_MASTER_ENABLED, true);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context ctx = getApplicationContext();
        if (!isMasterEnabled(ctx)) return Result.success();
        try {
            ensureChannels(ctx);
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String uid = sp.getString(KEY_UID, "");
            String sig = sp.getString(KEY_SIG, "");
            String fullUrl = FEED_URL;
            if (!uid.isEmpty() && !sig.isEmpty()) {
                fullUrl += "?uid=" + URLEncoder.encode(uid, "UTF-8") + "&sig=" + URLEncoder.encode(sig, "UTF-8");
            }

            URL url = new URL(fullUrl);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(12000);
            conn.setRequestProperty("User-Agent", "TIVO-ONE-Android/40.0");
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

            // 1. Official Notices (seed baseline on first sync; notify strictly ONCE for new IDs!)
            JSONArray broadcasts = json.optJSONArray("broadcasts");
            if (broadcasts != null && broadcasts.length() > 0) {
                int lastId = sp.getInt("last_broadcast_id", -1);
                JSONObject top = broadcasts.getJSONObject(0);
                int topId = top.optInt("id", 0);
                if (lastId == -1) {
                    sp.edit().putInt("last_broadcast_id", topId).apply();
                } else if (topId > lastId) {
                    sp.edit().putInt("last_broadcast_id", topId).apply();
                    postSystemNotification(ctx, top.optString("title", "TIVO ONE"), top.optString("body", ""), CHANNEL_UNIFIED, "", "ai");
                }
            }

            // 2. Official Support Replies (NEVER notify on old historical replies!)
            JSONArray supArr = json.optJSONArray("supportReplies");
            if (supArr != null && supArr.length() > 0) {
                String lastSup = sp.getString("last_support_id", "");
                JSONObject top = supArr.getJSONObject(0);
                String curSup = top.optString("id", "");
                if (lastSup.isEmpty()) {
                    if (!curSup.isEmpty()) sp.edit().putString("last_support_id", curSup).apply();
                } else if (!curSup.isEmpty() && !curSup.equals(lastSup)) {
                    sp.edit().putString("last_support_id", curSup).apply();
                    postSystemNotification(ctx, "TIVO ONE Support", top.optString("body", ""), CHANNEL_UNIFIED, "", "settings");
                }
            }

            // 3. Breaking News
            JSONArray newsArr = json.optJSONArray("news");
            if (newsArr != null && newsArr.length() > 0) {
                String lastSig = sp.getString("last_news_id", "");
                JSONObject first = newsArr.getJSONObject(0);
                String curId = first.optString("id", first.optString("title", ""));
                if (lastSig.isEmpty()) {
                    sp.edit().putString("last_news_id", curId).apply();
                } else if (!curId.isEmpty() && !curId.equals(lastSig)) {
                    sp.edit().putString("last_news_id", curId).apply();
                    postSystemNotification(ctx, first.optString("title", "TIVO ONE News"), first.optString("body", ""), CHANNEL_NEWS, "", "news");
                }
            }

            // 4. Live NASA Space Alerts
            JSONArray nasaArr = json.optJSONArray("nasa");
            if (nasaArr != null && nasaArr.length() > 0) {
                String lastNasa = sp.getString("last_nasa_id", "");
                JSONObject first = nasaArr.getJSONObject(0);
                String curId = first.optString("id", "");
                if (lastNasa.isEmpty()) {
                    sp.edit().putString("last_nasa_id", curId).apply();
                } else if (!curId.isEmpty() && !curId.equals(lastNasa)) {
                    sp.edit().putString("last_nasa_id", curId).apply();
                    postSystemNotification(ctx, first.optString("title", "TIVO ONE NASA"), first.optString("body", ""), CHANNEL_UNIFIED, "", "nasa");
                }
            }

            // 5. Live World Atlas Events
            JSONArray worldArr = json.optJSONArray("world");
            if (worldArr != null && worldArr.length() > 0) {
                String lastWorld = sp.getString("last_world_id", "");
                JSONObject first = worldArr.getJSONObject(0);
                String curId = first.optString("id", "");
                if (lastWorld.isEmpty()) {
                    sp.edit().putString("last_world_id", curId).apply();
                } else if (!curId.isEmpty() && !curId.equals(lastWorld)) {
                    sp.edit().putString("last_world_id", curId).apply();
                    postSystemNotification(ctx, first.optString("title", "TIVO ONE World"), first.optString("body", ""), CHANNEL_UNIFIED, "", "world");
                }
            }

            // 6. App Updates
            JSONObject upd = json.optJSONObject("update");
            if (upd != null) {
                String latestVer = upd.optString("latestAppVersion", "");
                String seenVer = sp.getString("last_seen_update_ver", "");
                if (seenVer.isEmpty() && !latestVer.isEmpty()) {
                    sp.edit().putString("last_seen_update_ver", latestVer).apply();
                } else if (!latestVer.isEmpty() && !latestVer.equals(seenVer)) {
                    sp.edit().putString("last_seen_update_ver", latestVer).apply();
                    postSystemNotification(ctx, "TIVO ONE Update v" + latestVer, upd.optString("updateNotes", "Official update available."), CHANNEL_UNIFIED, "", "settings");
                }
            }
        } catch (Exception ignored) {}
        return Result.success();
    }

    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            Uri defaultSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            AudioAttributes audioAttrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();

            NotificationChannel unified = new NotificationChannel(CHANNEL_UNIFIED, "TIVO ONE Alerts", NotificationManager.IMPORTANCE_HIGH);
            unified.setDescription("Official TIVO ONE notices, Support, World Atlas, NASA, AI and App Updates using your phone notification sound");
            unified.setSound(defaultSound, audioAttrs);
            unified.enableVibration(true);
            unified.enableLights(true);
            unified.setLightColor(Color.rgb(37, 99, 235));
            unified.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(unified);

            NotificationChannel news = new NotificationChannel(CHANNEL_NEWS, "TIVO ONE News", NotificationManager.IMPORTANCE_HIGH);
            news.setDescription("Real-time breaking World, Myanmar and Social news using your phone notification sound");
            news.setSound(defaultSound, audioAttrs);
            news.enableVibration(true);
            news.enableLights(true);
            news.setLightColor(Color.rgb(59, 130, 246));
            news.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(news);
        }
    }

    public static synchronized boolean postSystemNotification(Context ctx, String title, String body, String channelId, String subText, String targetTab) {
        if (!isMasterEnabled(ctx)) return false;
        try {
            ensureChannels(ctx);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return false;

            String safeTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "TIVO ONE";
            String safeBody = (body != null) ? body.trim() : "";

            // PERMANENT ONCE-ONLY CONTENT DEDUPLICATION (7-day window -> NEVER fires twice!)
            String dedupKey = (safeTitle + "|" + safeBody).toLowerCase();
            int notifId = 10000 + Math.abs(dedupKey.hashCode() % 500000);
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String tsPrefKey = "dedup_once_" + notifId;
            long prevTs = sp.getLong(tsPrefKey, 0L);
            long nowMs = System.currentTimeMillis();
            if (prevTs > 0L && (nowMs - prevTs) < 604800000L) {
                return false;
            }
            sp.edit().putLong(tsPrefKey, nowMs).apply();

            Intent intent = new Intent(ctx, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            if (targetTab != null && !targetTab.isEmpty()) {
                intent.putExtra("tivo_open_tab", targetTab);
            }
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
            PendingIntent pi = PendingIntent.getActivity(ctx, notifId & 0xffff, intent, flags);

            int smallIconId = ctx.getResources().getIdentifier("ic_tivo_notif", "drawable", ctx.getPackageName());
            if (smallIconId == 0) smallIconId = ctx.getApplicationInfo().icon;

            Bitmap realLogoBmp = null;
            try {
                int pngId = ctx.getResources().getIdentifier("tivo_notif_large", "drawable", ctx.getPackageName());
                if (pngId != 0) realLogoBmp = BitmapFactory.decodeResource(ctx.getResources(), pngId);
            } catch (Exception ignored) {}

            NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channelId)
                    .setSmallIcon(smallIconId)
                    .setColor(Color.rgb(37, 99, 235))
                    .setContentTitle(safeTitle)
                    .setContentText(safeBody)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setDefaults(NotificationCompat.DEFAULT_ALL)
                    .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))
                    .setShowWhen(true)
                    .setWhen(nowMs)
                    .setOnlyAlertOnce(true)
                    .setAutoCancel(true)
                    .setContentIntent(pi);

            if (realLogoBmp != null) {
                Person sender = new Person.Builder()
                        .setName(safeTitle)
                        .setIcon(IconCompat.createWithBitmap(realLogoBmp))
                        .build();
                NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(sender)
                        .addMessage(safeBody.isEmpty() ? safeTitle : safeBody, nowMs, sender);
                b.setStyle(style);
            } else {
                b.setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody).setBigContentTitle(safeTitle));
            }

            nm.notify(notifId, b.build());
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}
`;
fs.writeFileSync(path.join(javaDir, 'TivoBackgroundSyncWorker.java'), workerJava);

// 5. MainActivity.java (Adds Native Android Credential Manager In-App Google Account Picker + Graceful Fallback!)
const mainActPath = path.join(javaDir, 'MainActivity.java');
const mainActJava = `package com.tivoone.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.CustomCredential;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import com.getcapacitor.BridgeActivity;
import com.google.android.libraries.identity.googleid.GetGoogleIdOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final int REQ_PERMS = 4001;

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
                            try { request.grant(request.getResources()); } catch (Exception ignored) {}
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
        pushDeviceSystemStateToWeb();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        pushDeviceSystemStateToWeb();
    }

    private String getConfiguredWebClientId() {
        try {
            int resId = getResources().getIdentifier("tivo_google_web_client_id", "string", getPackageName());
            if (resId != 0) {
                String v = getString(resId);
                if (v != null && v.contains(".apps.googleusercontent.com")) return v.trim();
            }
            int defId = getResources().getIdentifier("default_web_client_id", "string", getPackageName());
            if (defId != 0) {
                String v = getString(defId);
                if (v != null && v.contains(".apps.googleusercontent.com")) return v.trim();
            }
        } catch (Exception ignored) {}
        return "";
    }

    private void launchNativeGoogleAccountPicker(final String fallbackAuthUrl) {
        final String clientId = getConfiguredWebClientId();
        if (clientId.isEmpty()) {
            openInChromeCustomTab(fallbackAuthUrl);
            return;
        }
        runOnUiThread(() -> {
            try {
                CredentialManager cm = CredentialManager.create(MainActivity.this);
                GetGoogleIdOption googleIdOption = new GetGoogleIdOption.Builder()
                        .setFilterByAuthorizedAccounts(false)
                        .setAutoSelectEnabled(false)
                        .setServerClientId(clientId)
                        .build();
                GetCredentialRequest request = new GetCredentialRequest.Builder()
                        .addCredentialOption(googleIdOption)
                        .build();
                cm.getCredentialAsync(
                        MainActivity.this,
                        request,
                        new CancellationSignal(),
                        ContextCompat.getMainExecutor(MainActivity.this),
                        new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                            @Override
                            public void onResult(GetCredentialResponse result) {
                                try {
                                    Credential cred = result.getCredential();
                                    if (cred instanceof CustomCredential
                                            && GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(cred.getType())) {
                                        GoogleIdTokenCredential gid = GoogleIdTokenCredential.createFrom(cred.getData());
                                        final String idToken = gid.getIdToken();
                                        if (idToken != null && !idToken.isEmpty()) {
                                            WebView wv = getBridge().getWebView();
                                            if (wv != null) {
                                                String js = "if(typeof window.onTivoNativeGoogleIdToken==='function'){window.onTivoNativeGoogleIdToken("
                                                        + JSONObject.quote(idToken) + ");}";
                                                wv.evaluateJavascript(js, null);
                                                return;
                                            }
                                        }
                                    }
                                } catch (Exception ignored) {}
                                openInChromeCustomTab(fallbackAuthUrl);
                            }

                            @Override
                            public void onError(@NonNull GetCredentialException e) {
                                String type = e.getType() != null ? e.getType() : "";
                                if (type.toLowerCase().contains("canceled")) {
                                    return;
                                }
                                openInChromeCustomTab(fallbackAuthUrl);
                            }
                        }
                );
            } catch (Exception e) {
                openInChromeCustomTab(fallbackAuthUrl);
            }
        });
    }

    private String buildDeviceSystemJson() {
        try {
            Locale loc = Locale.getDefault();
            int uiMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
            boolean isDark = (uiMode == Configuration.UI_MODE_NIGHT_YES);
            boolean notifOk = (Build.VERSION.SDK_INT >= 33)
                    ? (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
                        && NotificationManagerCompat.from(this).areNotificationsEnabled())
                    : NotificationManagerCompat.from(this).areNotificationsEnabled();
            JSONObject obj = new JSONObject();
            obj.put("language", loc.getLanguage());
            obj.put("country", loc.getCountry());
            obj.put("localeTag", loc.toLanguageTag());
            obj.put("displayCountry", loc.getDisplayCountry(loc));
            obj.put("timezone", TimeZone.getDefault().getID());
            obj.put("darkMode", isDark);
            obj.put("notificationsEnabled", notifOk);
            obj.put("masterNotifEnabled", TivoBackgroundSyncWorker.isMasterEnabled(this));
            obj.put("hasNativeGooglePicker", !getConfiguredWebClientId().isEmpty());
            return obj.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    private void pushDeviceSystemStateToWeb() {
        final String json = buildDeviceSystemJson();
        runOnUiThread(() -> {
            try {
                WebView webView = getBridge().getWebView();
                if (webView != null) {
                    String js = "if(typeof window.onTivoDeviceSystemChanged==='function'){window.onTivoDeviceSystemChanged("
                            + JSONObject.quote(json) + ");}";
                    webView.evaluateJavascript(js, null);
                }
            } catch (Exception ignored) {}
        });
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
        if (url == null || !url.startsWith("https://")) return;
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
                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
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
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (!needed.isEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), REQ_PERMS);
        }
    }

    public class TivoNativeBridge {
        private final Context ctx;
        TivoNativeBridge(Context c) { this.ctx = c; }

        @JavascriptInterface
        public String getDeviceSystemInfo() {
            return buildDeviceSystemJson();
        }

        @JavascriptInterface
        public void setBgSyncCredentials(String uid, String sig) {
            SharedPreferences sp = ctx.getSharedPreferences(TivoBackgroundSyncWorker.PREFS, Context.MODE_PRIVATE);
            sp.edit()
                    .putString(TivoBackgroundSyncWorker.KEY_UID, uid != null ? uid : "")
                    .putString(TivoBackgroundSyncWorker.KEY_SIG, sig != null ? sig : "")
                    .apply();
        }

        @JavascriptInterface
        public void setMasterNotifEnabled(boolean enabled) {
            SharedPreferences sp = ctx.getSharedPreferences(TivoBackgroundSyncWorker.PREFS, Context.MODE_PRIVATE);
            sp.edit().putBoolean(TivoBackgroundSyncWorker.KEY_MASTER_ENABLED, enabled).apply();
            if (enabled) {
                requestNotificationPermission();
                scheduleBackgroundNotifications();
            }
        }

        @JavascriptInterface
        public boolean openAppNotificationSettings() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        i.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                        i.putExtra(Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
                    } else {
                        i.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        i.setData(Uri.fromParts("package", ctx.getPackageName(), null));
                    }
                    startActivity(i);
                } catch (Exception ignored) {}
            });
            return true;
        }

        @JavascriptInterface
        public boolean startGoogleSignIn(String authUrl) {
            if (authUrl == null || !authUrl.startsWith("https://")) return false;
            launchNativeGoogleAccountPicker(authUrl);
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
        public boolean showNotification(String title, String body, String channelKey) {
            return showNotificationRich(title, body, channelKey, "", "news".equalsIgnoreCase(channelKey) ? "news" : "ai");
        }

        @JavascriptInterface
        public boolean showNotificationRich(String title, String body, String channelKey, String subText, String targetTab) {
            String ch = "news".equalsIgnoreCase(channelKey)
                    ? TivoBackgroundSyncWorker.CHANNEL_NEWS
                    : TivoBackgroundSyncWorker.CHANNEL_UNIFIED;
            return TivoBackgroundSyncWorker.postSystemNotification(ctx, title, body, ch, "", targetTab);
        }
    }
}
`;
fs.writeFileSync(mainActPath, mainActJava);

// 6. Install EXACT REAL TIVO ONE LOGO across ALL Android launcher densities
const legacySrc = fs.existsSync('frontend/app-logo-android.png') ? 'frontend/app-logo-android.png' : 'frontend/app-logo.png';
const fgSrc = fs.existsSync('frontend/app-logo-adaptive-fg.png') ? 'frontend/app-logo-adaptive-fg.png' : legacySrc;

for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
  const dir = `android/app/src/main/res/mipmap-${density}`;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith('ic_launcher') && f.endsWith('.webp')) fs.unlinkSync(path.join(dir, f));
    }
    fs.copyFileSync(legacySrc, path.join(dir, 'ic_launcher.png'));
    fs.copyFileSync(legacySrc, path.join(dir, 'ic_launcher_round.png'));
    fs.copyFileSync(fgSrc, path.join(dir, 'ic_launcher_foreground.png'));
  }
}

const bgXmlPath = 'android/app/src/main/res/values/ic_launcher_background.xml';
fs.mkdirSync(path.dirname(bgXmlPath), { recursive: true });
fs.writeFileSync(bgXmlPath, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#040812</color>\n</resources>\n`);

const drawBgPath = 'android/app/src/main/res/drawable/ic_launcher_background.xml';
if (fs.existsSync(drawBgPath)) {
  fs.writeFileSync(drawBgPath, `<?xml version="1.0" encoding="utf-8"?>\n<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">\n    <solid android:color="#040812" />\n</shape>\n`);
}
const drawV24Fg = 'android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml';
if (fs.existsSync(drawV24Fg)) fs.unlinkSync(drawV24Fg);

const stylesPath = 'android/app/src/main/res/values/styles.xml';
if (fs.existsSync(stylesPath)) {
  let st = fs.readFileSync(stylesPath, 'utf8');
  st = st.replace(/#FFFFFF/gi, '#000000');
  fs.writeFileSync(stylesPath, st);
}

// 7. Auto-Wire Instant Native Firebase Cloud Messaging (FCM) if android/app/google-services.json exists
const gsJsonPath = 'android/app/google-services.json';
if (fs.existsSync(gsJsonPath)) {
  const rootGradlePath = 'android/build.gradle';
  if (fs.existsSync(rootGradlePath)) {
    let rGradle = fs.readFileSync(rootGradlePath, 'utf8');
    if (!rGradle.includes('com.google.gms:google-services')) {
      rGradle = rGradle.replace(/dependencies\s*\{/, 'dependencies {\n        classpath "com.google.gms:google-services:4.4.2"');
      fs.writeFileSync(rootGradlePath, rGradle);
    }
  }
  let appG = fs.readFileSync(gradlePath, 'utf8');
  if (!appG.includes('firebase-messaging')) {
    appG = appG.replace(/dependencies\s*\{/, 'dependencies {\n    implementation "com.google.firebase:firebase-messaging:24.0.3"');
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
                : TivoBackgroundSyncWorker.CHANNEL_UNIFIED;
        TivoBackgroundSyncWorker.postSystemNotification(getApplicationContext(), title, body, ch, "", "news".equalsIgnoreCase(type) ? "news" : "ai");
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
}

console.log(`Configured Official TIVO ONE Android v${VER_NAME} (${VER_CODE}) with Native Google Credential Manager Picker, 7-Day Once-Only Notif Dedup & Real Circular Logo.`);
