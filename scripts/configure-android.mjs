import fs from 'node:fs';
import path from 'node:path';

const VER_NAME = process.env.VER_NAME || '28.0.0';
const VER_CODE = parseInt(process.env.VER_CODE || '28', 10) || 28;

// 1. Add required Android permissions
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
fs.writeFileSync(manifestPath, manifest);

// 2. Set versionCode and versionName in app/build.gradle
const gradlePath = 'android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');
gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${VER_CODE}`);
gradle = gradle.replace(/versionName\s+"[^"]+"/, `versionName "${VER_NAME}"`);
fs.writeFileSync(gradlePath, gradle);

// 3. Configure MainActivity.java:
//    - Third-party cookies + DOM storage + instant media playback
//    - Native Android Status-Bar Notification JS Bridge (window.TivoAndroidNative.showNotification)
//    - Runtime POST_NOTIFICATIONS & RECORD_AUDIO permission request + WebChromeClient media/GPS grant
const mainActPath = 'android/app/src/main/java/com/tivoone/app/MainActivity.java';
const mainActJava = `package com.tivoone.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {
    private static final String CHANNEL_GENERAL = "tivo_one_alerts";
    private static final String CHANNEL_NEWS = "tivo_one_news";
    private static final int REQ_PERMS = 2801;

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

// Force Adaptive Icon background color to pure #000000 black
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

console.log(`Configured Official TIVO ONE Android v${VER_NAME} (${VER_CODE}) with pure black zero-white adaptive icon & native notification bridge.`);
