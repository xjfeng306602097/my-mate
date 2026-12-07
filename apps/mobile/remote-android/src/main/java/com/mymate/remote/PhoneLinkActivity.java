package com.mymate.remote;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.net.ssl.SSLHandshakeException;
import org.json.JSONObject;
import javax.crypto.spec.GCMParameterSpec;

public final class PhoneLinkActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + HOST;
    private static final String KEY_ALIAS = "my-mate-phone-link-v1";
    private static final int CAMERA = 41;
    private static final int SAVE = 42;
    private static final Map<String, String> ASSETS = new HashMap<>();
    static {
        ASSETS.put("/", "text/html");
        ASSETS.put("/mobile.css", "text/css");
        ASSETS.put("/mobile.js", "text/javascript");
        ASSETS.put("/link-mobile.js", "text/javascript");
        ASSETS.put("/link-transport.js", "text/javascript");
        ASSETS.put("/phone-link-wire.js", "text/javascript");
        ASSETS.put("/jsqr.js", "text/javascript");
        ASSETS.put("/icon.svg", "image/svg+xml");
    }

    private WebView web;
    private PermissionRequest cameraRequest;
    private SharedPreferences preferences;
    private final Bridge bridge = new Bridge();
    private final ExecutorService lanExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean lanBusy = new AtomicBoolean();

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        SharedPreferences manual = getSharedPreferences(RemoteActivity.CONNECTION_PREFERENCES, MODE_PRIVATE);
        String lastMode = manual.getString(RemoteActivity.CONNECTION_MODE, "");
        if (!"qr".equals(lastMode) && !manual.getString("origin", "").isEmpty()) {
            startActivity(new Intent(this, RemoteActivity.class));
            finish();
            return;
        }
        preferences = getSharedPreferences("phone_link", MODE_PRIVATE);
        web = new WebView(this);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFFF6F8F5);
        web.setBackgroundColor(0xFFF6F8F5);
        root.addView(web, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
                return insets;
            });
        }
        setContentView(root);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setSafeBrowsingEnabled(true);
        web.addJavascriptInterface(bridge, "MyMateAndroid");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isAsset(request.getUrl()) || !"/".equals(request.getUrl().getPath());
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isAsset(url) && "GET".equals(request.getMethod())) {
                    try {
                        String path = url.getPath();
                        InputStream content = getAssets().open("/".equals(path) ? "index.html" : path.substring(1));
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src blob:; connect-src wss: "
                            + (BuildConfig.DEBUG ? "ws://127.0.0.1:* " : "") + "; frame-src 'none'; base-uri 'none'; form-action 'none'");
                        headers.put("X-Content-Type-Options", "nosniff");
                        return new WebResourceResponse(ASSETS.get(path), "UTF-8", 200, "OK", headers, content);
                    } catch (java.io.IOException ignored) {}
                }
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) {
                runOnUiThread(() -> {
                    if (!ORIGIN.equals(request.getOrigin().toString().replaceAll("/$", ""))
                        || !Arrays.equals(request.getResources(), new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE })
                        || cameraRequest != null || isFinishing()) { request.deny(); return; }
                    if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) request.grant(request.getResources());
                    else { cameraRequest = request; requestPermissions(new String[] { Manifest.permission.CAMERA }, CAMERA); }
                });
            }

            @Override public void onPermissionRequestCanceled(PermissionRequest request) {
                if (cameraRequest == request) cameraRequest = null;
            }
        });
        web.loadUrl(ORIGIN + "/");
    }

    private static boolean isAsset(Uri url) {
        return "https".equals(url.getScheme()) && HOST.equals(url.getHost()) && url.getUserInfo() == null
            && (url.getPort() == -1 || url.getPort() == 443) && url.getQuery() == null && ASSETS.containsKey(url.getEncodedPath());
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(requestCode, permissions, grants);
        if (requestCode != CAMERA || cameraRequest == null) return;
        PermissionRequest request = cameraRequest;
        cameraRequest = null;
        if (grants.length == 1 && grants[0] == PackageManager.PERMISSION_GRANTED) request.grant(request.getResources());
        else request.deny();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == SAVE) bridge.openDestination(resultCode == RESULT_OK && data != null ? data.getData() : null);
    }

    @Override protected void onPause() { web.onPause(); super.onPause(); }
    @Override protected void onResume() { super.onResume(); if (web != null) web.onResume(); }
    @Override public void onBackPressed() {
        web.evaluateJavascript("(() => { const button = document.getElementById('back'); "
            + "if (button && !button.hidden) { button.click(); return true; } return false; })()", handled -> {
            if (!"true".equals(handled) && !isFinishing() && !isDestroyed()) super.onBackPressed();
        });
    }
    @Override protected void onDestroy() {
        lanExecutor.shutdownNow();
        if (cameraRequest != null) cameraRequest.deny();
        cameraRequest = null;
        bridge.finishSave(false);
        if (web != null) {
            web.removeJavascriptInterface("MyMateAndroid");
            if (web.getParent() instanceof android.view.ViewGroup) ((android.view.ViewGroup) web.getParent()).removeView(web);
            web.destroy();
        }
        super.onDestroy();
    }

    private SecretKey linkKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());
        return generator.generateKey();
    }

    private void sendLanAnswer(String id, String response) {
        runOnUiThread(() -> {
            if (web == null || isFinishing()) return;
            web.evaluateJavascript("globalThis.dispatchEvent(new CustomEvent('my-mate-lan-answer',{detail:{id:"
                + JSONObject.quote(id) + ",response:" + JSONObject.quote(response) + "}}))", null);
        });
    }

    public final class Bridge {
        private String state = "idle";
        private Uri destination;
        private OutputStream output;

        @JavascriptInterface public boolean isDebug() { return BuildConfig.DEBUG; }
        @JavascriptInterface public void exchangeLanOffer(String id, String target, String pin, String body) {
            if (id == null || !id.matches("[a-f0-9-]{36}") || target == null || target.length() > 240
                    || pin == null || body == null || body.length() > 96 * 1024 || lanExecutor.isShutdown()) return;
            if (!lanBusy.compareAndSet(false, true)) {
                sendLanAnswer(id, "{\"type\":\"busy\"}");
                return;
            }
            lanExecutor.execute(() -> {
                String response;
                try { response = LanOfferClient.exchange(target, pin, body); }
                catch (SSLHandshakeException error) { response = "{\"type\":\"identity_error\"}"; }
                catch (Exception error) { response = "{\"type\":\"offline\"}"; }
                finally { lanBusy.set(false); }
                sendLanAnswer(id, response);
            });
        }

        @JavascriptInterface public synchronized String getLink() {
            String stored = preferences.getString("sealed_link", "");
            if (stored.isEmpty()) return "";
            try {
                byte[] value = Base64.decode(stored, Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, linkKey(), new GCMParameterSpec(128, value, 0, 12));
                return new String(cipher.doFinal(value, 12, value.length - 12), StandardCharsets.UTF_8);
            } catch (Exception error) { return ""; }
        }

        @JavascriptInterface public synchronized boolean saveLink(String value) {
            if (value == null || value.length() > 2500) return false;
            if (value.isEmpty()) return preferences.edit().remove("sealed_link").commit();
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, linkKey());
                byte[] iv = cipher.getIV();
                if (iv.length != 12) return false;
                byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
                byte[] sealed = Arrays.copyOf(iv, iv.length + encrypted.length);
                System.arraycopy(encrypted, 0, sealed, iv.length, encrypted.length);
                return preferences.edit().putString("sealed_link", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit();
            } catch (Exception error) { return false; }
        }

        @JavascriptInterface public void openManual() {
            runOnUiThread(() -> {
                getSharedPreferences(RemoteActivity.CONNECTION_PREFERENCES, MODE_PRIVATE)
                    .edit().putString(RemoteActivity.CONNECTION_MODE, "manual").apply();
                startActivity(new Intent(PhoneLinkActivity.this, RemoteActivity.class));
            });
        }

        @JavascriptInterface public boolean openHttpsPairing(String target) {
            final String page;
            try { page = ConnectionAddress.httpsPairingPage(target); }
            catch (IllegalArgumentException error) { return false; }
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                startActivity(new Intent(PhoneLinkActivity.this, RemoteActivity.class).putExtra(RemoteActivity.HTTPS_PAIRING_PAGE, page));
                finish();
            });
            return true;
        }

        @JavascriptInterface public synchronized boolean beginSave(String name) {
            if (!"idle".equals(state) || name == null) return false;
            String filename = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
            if (filename.isEmpty()) filename = "my-mate-artifact";
            String title = filename.substring(0, Math.min(filename.length(), 120));
            state = "waiting";
            runOnUiThread(() -> {
                try { startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, title), SAVE); }
                catch (android.content.ActivityNotFoundException error) { openDestination(null); }
            });
            return true;
        }

        synchronized void openDestination(Uri uri) {
            if (!"waiting".equals(state)) return;
            destination = uri;
            try { if (uri != null && "content".equals(uri.getScheme())) output = getContentResolver().openOutputStream(uri); }
            catch (java.io.IOException | SecurityException ignored) {}
            state = output == null ? "cancelled" : "ready";
        }

        @JavascriptInterface public synchronized String saveState() { return state; }

        @JavascriptInterface public synchronized boolean writeSaveChunk(String bytes) {
            if (output == null || bytes == null || bytes.length() > 17_000) return false;
            try { output.write(Base64.decode(bytes, Base64.NO_WRAP)); return true; }
            catch (java.io.IOException | IllegalArgumentException error) { return false; }
        }

        @JavascriptInterface public synchronized boolean finishSave(boolean complete) {
            boolean ok = complete && output != null;
            try { if (output != null) output.close(); }
            catch (java.io.IOException error) { ok = false; }
            if (!ok && destination != null) {
                try { DocumentsContract.deleteDocument(getContentResolver(), destination); }
                catch (java.io.IOException | RuntimeException ignored) {}
            }
            destination = null;
            output = null;
            state = "idle";
            return ok;
        }
    }
}
