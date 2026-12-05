import fs from 'node:fs';
import path from 'node:path';

const VER_NAME = process.env.VER_NAME || '31.0.0';
const VER_CODE = parseInt(process.env.VER_CODE || '31', 10) || 31;

// 1. Add required Android permissions + tivoone://auth deep-link intent-filter
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
let manifest = fs.readFileSync(manifestPath, 'utf8');
const perms = [
  'android.permission.INTERNET',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.CAMERA',
  'android.permission.ACCESS_FINE_LOCATION',
  'android.permission.ACCESS_COARSE_LOCATION',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.VIBRATE'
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

// 2. Set versionCode, versionName, and add androidx.browser for Chrome Custom Tabs in app/build.gradle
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
fs.writeFileSync(gradlePath, gradle);

// 3. Configure MainActivity.java:
//    - Chrome Custom Tabs Direct 1-Tap Google Sign-In (startGoogleSignIn + tivoone://auth callback)
//    - Native Android Status-Bar Notification JS Bridge (showNotification)
//    - Third-party cookies + DOM storage + WebChromeClient mic/camera/GPS permission grant
const mainActPath = 'android/app/src/main/java/com/tivoone/app/MainActivity.java';
const mainActJava = `package com.tivoone.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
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
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String CHANNEL_GENERAL = "tivo_one_alerts";
    private static final String CHANNEL_NEWS = "tivo_one_news";
    private static final int REQ_PERMS = 2901;

    private String pendingAuthCode = "";
    private String pendingAuthNonce = "";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createNotificationChannels();
        requestEssentialPermissions();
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
        handleAuthIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAuthIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        deliverPendingAuthToWeb();
    }

    private void handleAuthIntent(Intent intent) {
        if (intent == null) return;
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

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel general = new NotificationChannel(CHANNEL_GENERAL, "TIVO ONE Official Alerts", NotificationManager.IMPORTANCE_HIGH);
            general.setDescription("Admin support replies, official notices, and updates");
            general.enableVibration(true);
            nm.createNotificationChannel(general);

            NotificationChannel news = new NotificationChannel(CHANNEL_NEWS, "TIVO ONE Breaking News", NotificationManager.IMPORTANCE_HIGH);
            news.setDescription("Real-time global and social media breaking news alerts");
            news.enableVibration(true);
            nm.createNotificationChannel(news);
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
        public boolean showNotification(String title, String body, String channelKey) {
            try {
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm == null) return false;
                String ch = "news".equalsIgnoreCase(channelKey) ? CHANNEL_NEWS : CHANNEL_GENERAL;
                Intent intent = new Intent(ctx, MainActivity.class);
                intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
                PendingIntent pi = PendingIntent.getActivity(ctx, (int) (System.currentTimeMillis() & 0xffff), intent, flags);
                NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, ch)
                        .setSmallIcon(ctx.getApplicationInfo().icon)
                        .setContentTitle(title != null && !title.isEmpty() ? title : "TIVO ONE")
                        .setContentText(body != null ? body : "")
                        .setStyle(new NotificationCompat.BigTextStyle().bigText(body != null ? body : ""))
                        .setPriority(NotificationCompat.PRIORITY_HIGH)
                        .setAutoCancel(true)
                        .setContentIntent(pi);
                nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), b.build());
                return true;
            } catch (Exception e) {
                return false;
            }
        }
    }
}
`;
fs.writeFileSync(mainActPath, mainActJava);

// 4. Install EXACT REAL TIVO ONE LOGO across ALL Android launcher densities (ZERO white background!)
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

console.log(`Configured Official TIVO ONE Android v${VER_NAME} (${VER_CODE}) with Chrome Custom Tabs Direct Google Login, deep link & pure black zero-white logo.`);
