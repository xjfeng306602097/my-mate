package com.mymate.remote;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.InputType;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONTokener;
import org.json.JSONObject;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class RemoteActivity extends Activity {
    static final String CONNECTION_PREFERENCES = "remote_pc";
    static final String CONNECTION_MODE = "connection_mode";
    static final String HTTPS_PAIRING_PAGE = "https_pairing_page";
    private static final int BACKGROUND = Color.rgb(245, 247, 244);
    private static final int GREEN = Color.rgb(35, 100, 72);
    private static final int SAVE_ARTIFACT = 31;
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();
    private SharedPreferences preferences;
    private LinearLayout root;
    private FrameLayout content;
    private WebView webView;
    private ProgressBar progress;
    private volatile String origin = "";
    private long pausedAt;
    private boolean pageFailed;
    private Download pendingDownload;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        preferences = getSharedPreferences(CONNECTION_PREFERENCES, MODE_PRIVATE);
        origin = preferences.getString("origin", "");
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BACKGROUND);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                android.graphics.Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
                return insets;
            });
        }
        String pairing = getIntent().getStringExtra(HTTPS_PAIRING_PAGE);
        getIntent().removeExtra(HTTPS_PAIRING_PAGE);
        if (pairing != null) {
            try {
                String page = ConnectionAddress.httpsPairingPage(pairing);
                String next = "https://" + URI.create(page).getRawAuthority();
                boolean changed = !origin.isEmpty() && !origin.equals(next);
                origin = next;
                preferences.edit().putString("origin", next).putString(CONNECTION_MODE, "manual").remove("last_page").apply();
                if (changed) CookieManager.getInstance().removeAllCookies(removed -> {
                    CookieManager.getInstance().flush();
                    if (!isFinishing() && !isDestroyed()) openChat(page);
                });
                else openChat(page);
                return;
            } catch (IllegalArgumentException error) { toast(error.getMessage()); }
        }
        if (origin.isEmpty()) showConnectionForm();
        else {
            try { origin = ConnectionAddress.normalize(origin, BuildConfig.DEBUG); openChat(savedPage()); }
            catch (IllegalArgumentException error) { showConnectionForm(); }
        }
    }

    private int dp(int value) { return Math.round(getResources().getDisplayMetrics().density * value); }
    private TextView text(String value, int size) {
        TextView view = new TextView(this); view.setText(value); view.setTextSize(size); view.setTextColor(Color.rgb(32, 51, 44));
        return view;
    }
    private Button button(String label, Runnable action) {
        Button button = new Button(this); button.setText(label); button.setAllCaps(false); button.setTextColor(GREEN);
        button.setOnClickListener(view -> action.run()); return button;
    }
    private String savedPage() {
        String saved = preferences.getString("last_page", origin + "/");
        return ConnectionAddress.appPage(origin, saved) ? saved : origin + "/";
    }

    private void showConnectionForm() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(this);
        LinearLayout form = new LinearLayout(this); form.setOrientation(LinearLayout.VERTICAL); form.setPadding(dp(26), dp(42), dp(26), dp(24));
        scroll.addView(form); root.addView(scroll, new LinearLayout.LayoutParams(-1, -1));
        TextView brand = text("my mate", 28); brand.setTextColor(GREEN); form.addView(brand);
        TextView title = text("连接你的电脑", 26); title.setPadding(0, dp(30), 0, dp(14)); form.addView(title);
        TextView hint = text("从电脑端的「设置 → 手机访问」复制 HTTPS 地址。", 16); hint.setLineSpacing(dp(4), 1); form.addView(hint);
        TextView label = text("电脑地址", 14); label.setPadding(0, dp(28), 0, dp(8)); form.addView(label);
        EditText address = new EditText(this); address.setSingleLine(true); address.setTextSize(16); address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setHint("https://phone.example.com"); address.setText(origin); address.setContentDescription("电脑 HTTPS 地址"); form.addView(address, new LinearLayout.LayoutParams(-1, dp(56)));
        TextView error = text("", 14); error.setTextColor(Color.rgb(157, 63, 44)); form.addView(error);
        Button connect = button("连接电脑", () -> {
            try {
                String next = ConnectionAddress.normalize(address.getText().toString(), BuildConfig.DEBUG);
                boolean changed = !origin.isEmpty() && !origin.equals(next);
                destroyWebView(); origin = next;
                preferences.edit().putString("origin", next).putString(CONNECTION_MODE, "manual").apply();
                if (changed) {
                    preferences.edit().remove("last_page").apply();
                    CookieManager.getInstance().removeAllCookies(removed -> { CookieManager.getInstance().flush(); openChat(origin + "/"); });
                } else openChat(savedPage());
            } catch (IllegalArgumentException invalid) { error.setText(invalid.getMessage()); }
        });
        LinearLayout.LayoutParams connectLayout = new LinearLayout.LayoutParams(-1, dp(56)); connectLayout.topMargin = dp(18); form.addView(connect, connectLayout);
        TextView detail = text("首次连接可扫描电脑端的二维码，也可以输入地址和一次性配对码。公网 HTTPS 地址可以使用移动数据连接。", 14);
        detail.setPadding(0, dp(22), 0, 0); detail.setLineSpacing(dp(4), 1); form.addView(detail);
        form.addView(button("查看连接步骤", this::showHelp));
        form.addView(button("使用二维码配对", this::openQrPairing));
        TextView version = text("测试版 " + BuildConfig.VERSION_NAME, 12); version.setPadding(0, dp(18), 0, 0); form.addView(version);
    }

    private void showHelp() {
        new AlertDialog.Builder(this).setTitle("连接步骤")
            .setMessage("在电脑端打开「设置 → 手机访问」。扫描公网 HTTPS 二维码并在电脑上确认；也可以输入 HTTPS 地址和一次性配对码。\n\n如果用的是 Tailscale 私网地址，请让两台设备加入同一私网。电脑需要保持开机并运行 My Mate。")
            .setPositiveButton("知道了", null).show();
    }

    private void openQrPairing() {
        preferences.edit().putString(CONNECTION_MODE, "qr").apply();
        startActivity(new Intent(this, PhoneLinkActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP));
        finish();
    }

    private void openChat(String page) {
        destroyWebView(); root.removeAllViews();
        LinearLayout toolbar = new LinearLayout(this); toolbar.setPadding(dp(12), 0, dp(6), 0); toolbar.setGravity(android.view.Gravity.CENTER_VERTICAL);
        TextView host = text(URI.create(origin).getHost(), 12); host.setSingleLine(true); host.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        toolbar.addView(host, new LinearLayout.LayoutParams(0, dp(44), 1)); host.setGravity(android.view.Gravity.CENTER_VERTICAL);
        toolbar.addView(button("连接设置", () -> new AlertDialog.Builder(this).setTitle("连接设置")
            .setItems(new String[]{"刷新会话", "更换电脑", "使用二维码配对", "连接帮助"}, (dialog, choice) -> {
                if (choice == 0) reloadChat();
                else if (choice == 1) { rememberPage(); destroyWebView(); showConnectionForm(); }
                else if (choice == 2) openQrPairing();
                else showHelp();
            }).show()));
        root.addView(toolbar);
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal); progress.setIndeterminate(true); root.addView(progress, new LinearLayout.LayoutParams(-1, dp(2)));
        content = new FrameLayout(this); root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
        webView = new WebView(this); webView.setBackgroundColor(BACKGROUND);
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false); settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW); settings.setSafeBrowsingEnabled(true);
        settings.setSupportMultipleWindows(false); settings.setJavaScriptCanOpenWindowsAutomatically(false);
        CookieManager.getInstance().setAcceptCookie(true); CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest request) { runOnUiThread(request::deny); }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (ConnectionAddress.appPage(origin, url)) return false;
                if (request.isForMainFrame() && ConnectionAddress.artifact(origin, url)) return false;
                else if (request.isForMainFrame()) toast("已阻止离开当前电脑的页面。");
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (ConnectionAddress.sameOrigin(origin, request.getUrl().toString())) return null;
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                if (view != webView) return; pageFailed = false; progress.setVisibility(View.VISIBLE);
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (view != webView) return; progress.setVisibility(View.GONE);
                if (!pageFailed) rememberPage();
            }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (view == webView && request.isForMainFrame()) showConnectionError("暂时连不上电脑", "请确认 My Mate 正在运行，核对公网隧道或私网连接状态。");
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (view == webView && request.isForMainFrame()) showConnectionError("电脑拒绝了连接", "请核对电脑端「手机访问」里保存的 HTTPS 地址。");
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                if (view == webView) showConnectionError("无法验证电脑身份", "HTTPS 证书校验失败。请核对电脑地址和证书。");
            }
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                if (view == webView) { content.removeView(view); view.destroy(); webView = null; showConnectionError("会话页面已暂停", "重新连接后可以继续查看电脑上的任务。"); }
                return true;
            }
        });
        webView.setDownloadListener((url, agent, disposition, mime, length) -> startDownload(url, disposition, mime));
        content.addView(webView, new FrameLayout.LayoutParams(-1, -1)); webView.loadUrl(ConnectionAddress.appPage(origin, page) ? page : origin + "/");
    }

    private void showConnectionError(String title, String message) {
        pageFailed = true;
        progress.setVisibility(View.GONE); if (webView != null) webView.setVisibility(View.GONE);
        LinearLayout error = new LinearLayout(this); error.setTag("connection_error"); error.setOrientation(LinearLayout.VERTICAL); error.setPadding(dp(24), dp(32), dp(24), dp(24));
        error.addView(text(title, 24)); TextView detail = text(message, 16); detail.setPadding(0, dp(18), 0, dp(18)); error.addView(detail);
        error.addView(button("重新连接", this::reloadChat)); error.addView(button("修改电脑地址", () -> { destroyWebView(); showConnectionForm(); }));
        View previous = content.findViewWithTag("connection_error"); if (previous != null) content.removeView(previous); content.addView(error);
    }
    private void reloadChat() {
        if (webView != null && ConnectionAddress.appPage(origin, webView.getUrl())) {
            View error = content.findViewWithTag("connection_error"); if (error != null) content.removeView(error);
            pageFailed = false; webView.setVisibility(View.VISIBLE); webView.reload();
        } else openChat(savedPage());
    }
    private void rememberPage() {
        String page = webView == null ? null : webView.getUrl();
        if (page != null && !page.contains("#mymate-pair-") && ConnectionAddress.appPage(origin, page)) preferences.edit().putString("last_page", page).apply();
    }
    private void destroyWebView() {
        if (webView != null) {
            if (webView.getParent() instanceof android.view.ViewGroup) ((android.view.ViewGroup) webView.getParent()).removeView(webView);
            webView.stopLoading(); webView.destroy(); webView = null;
        }
    }

    private void startDownload(String url, String disposition, String mime) {
        if (!ConnectionAddress.artifact(origin, url)) { toast("仅允许下载当前电脑会话的产物。"); return; }
        if (pendingDownload != null) { toast("请先完成当前文件的保存。"); return; }
        WebView source = webView;
        if (source == null) return;
        String fallback = URLUtil.guessFileName(url, disposition, mime);
        // Some Android WebViews omit metadata when they delegate the download.
        // Read the matching link's name from the current, trusted page instead.
        source.evaluateJavascript("(() => Array.from(document.querySelectorAll('a[download]')).find(link => link.href === "
            + JSONObject.quote(url) + ")?.download || '')()", result -> {
                if (source != webView || isFinishing() || !ConnectionAddress.artifact(origin, url)) return;
                String name = fallback;
                try {
                    Object value = result == null ? null : new JSONTokener(result).nextValue();
                    if (value instanceof String && !((String) value).trim().isEmpty()) name = (String) value;
                } catch (org.json.JSONException ignored) {}
                chooseDownloadDestination(url, name, mime);
            });
    }

    private void chooseDownloadDestination(String url, String suggestedName, String mime) {
        if (pendingDownload != null) { toast("请先完成当前文件的保存。"); return; }
        String name = suggestedName.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (name.isEmpty() || name.equals(".") || name.equals("..")) name = "my-mate-output";
        pendingDownload = new Download(origin, url, CookieManager.getInstance().getCookie(url));
        Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime == null ? "application/octet-stream" : mime).putExtra(Intent.EXTRA_TITLE, name);
        try { startActivityForResult(picker, SAVE_ARTIFACT); }
        catch (android.content.ActivityNotFoundException missing) { pendingDownload = null; toast("没有可用的文件保存应用。"); }
    }
    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != SAVE_ARTIFACT) return;
        Download request = pendingDownload; pendingDownload = null;
        if (request == null || resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri destination = data.getData(); toast("正在从电脑下载…");
        downloads.execute(() -> {
            HttpURLConnection connection = null;
            try {
                if (!ConnectionAddress.artifact(request.origin, request.url)) throw new java.io.IOException("Invalid artifact origin");
                connection = (HttpURLConnection) new java.net.URL(request.url).openConnection();
                connection.setInstanceFollowRedirects(false); connection.setConnectTimeout(15_000); connection.setReadTimeout(30_000);
                if (request.cookie != null) connection.setRequestProperty("Cookie", request.cookie);
                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) throw new java.io.IOException("Download rejected");
                try (InputStream input = connection.getInputStream(); OutputStream output = getContentResolver().openOutputStream(destination)) {
                    if (output == null) throw new java.io.IOException("Cannot open destination");
                    byte[] buffer = new byte[32 * 1024]; int count;
                    while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
                }
                runOnUiThread(() -> toast("文件已保存。"));
            } catch (Exception error) { runOnUiThread(() -> toast("下载未完成，请核对电脑连接和登录状态后重试。")); }
            finally { if (connection != null) connection.disconnect(); }
        });
    }
    private void toast(String value) { if (!isFinishing() && !isDestroyed()) Toast.makeText(this, value, Toast.LENGTH_LONG).show(); }

    @Override protected void onPause() {
        rememberPage(); CookieManager.getInstance().flush(); pausedAt = SystemClock.elapsedRealtime();
        if (webView != null) webView.onPause(); super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            // Reload only the same WebView: it retains sessionStorage drafts
            // and request IDs, while the PC remains the execution authority.
            if (pausedAt > 0 && SystemClock.elapsedRealtime() - pausedAt > 5_000 && !pageFailed) webView.reload();
        }
        pausedAt = 0;
    }
    @Override protected void onDestroy() { destroyWebView(); downloads.shutdownNow(); super.onDestroy(); }
    @Override public void onBackPressed() {
        if (webView != null && webView.isShown()) {
            String page = webView.getUrl();
            if (ConnectionAddress.appPage(origin, page) && URI.create(page).getRawFragment() != null) { webView.loadUrl(origin + "/"); return; }
            if (webView.canGoBack()) { webView.goBack(); return; }
        }
        super.onBackPressed();
    }
    private static final class Download {
        final String origin, url, cookie;
        Download(String origin, String url, String cookie) { this.origin = origin; this.url = url; this.cookie = cookie; }
    }
}
