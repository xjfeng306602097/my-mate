package com.mymate.remote;

import java.net.URI;
import java.util.Locale;

/** One user-selected PC origin; no URL-prefix comparisons or embedded secrets. */
public final class ConnectionAddress {
    private ConnectionAddress() {}

    public static String normalize(String value, boolean localDebug) {
        try {
            URI uri = new URI(value.trim());
            String scheme = lower(uri.getScheme()), host = lower(uri.getHost());
            boolean local = "http".equals(scheme) && localDebug && ("127.0.0.1".equals(host) || "localhost".equals(host));
            if (!("https".equals(scheme) || local) || host.isEmpty() || uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null ||
                !(uri.getRawPath() == null || uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath())) || uri.getPort() == 0 || uri.getPort() > 65535 || host.contains(":")) throw new IllegalArgumentException();
            int port = uri.getPort();
            return scheme + "://" + host + (port == -1 || port == ("https".equals(scheme) ? 443 : 80) ? "" : ":" + port);
        } catch (Exception error) {
            throw new IllegalArgumentException("请输入电脑端提供的 HTTPS 地址，不要带路径、账号或配对码。", error);
        }
    }

    public static boolean sameOrigin(String origin, String target) {
        try {
            URI base = new URI(origin), url = new URI(target);
            return url.getRawUserInfo() == null && lower(base.getScheme()).equals(lower(url.getScheme())) &&
                !lower(url.getHost()).isEmpty() && lower(base.getHost()).equals(lower(url.getHost())) && port(base) == port(url);
        } catch (Exception error) { return false; }
    }

    public static String httpsPairingPage(String value) {
        if (value == null || value.length() > 512) throw new IllegalArgumentException("无效的公网配对二维码。");
        try {
            URI uri = new URI(value);
            String fragment = uri.getRawFragment();
            if (!"https".equals(lower(uri.getScheme())) || uri.getHost() == null || uri.getRawQuery() != null
                    || !(uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))
                    || fragment == null || !fragment.matches("mymate-pair-[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException();
            return normalize("https://" + uri.getRawAuthority(), false) + "/#" + fragment;
        } catch (Exception error) {
            throw new IllegalArgumentException("无效的公网配对二维码。", error);
        }
    }

    public static boolean appPage(String origin, String target) {
        try {
            URI url = new URI(target);
            return sameOrigin(origin, target) && (url.getRawPath() == null || url.getRawPath().isEmpty() || "/".equals(url.getRawPath())) &&
                url.getRawQuery() == null && (url.getRawFragment() == null || url.getRawFragment().matches("[A-Za-z0-9_-]{0,160}"));
        } catch (Exception error) { return false; }
    }

    public static boolean artifact(String origin, String target) {
        try {
            URI url = new URI(target);
            return sameOrigin(origin, target) && url.getRawQuery() == null && url.getRawFragment() == null &&
                url.getRawPath().matches("/remote/api/sessions/[A-Za-z0-9_-]{1,160}/artifacts/[A-Za-z0-9_-]{1,160}/download");
        } catch (Exception error) { return false; }
    }

    private static String lower(String value) { return value == null ? "" : value.toLowerCase(Locale.ROOT); }
    private static int port(URI uri) { return uri.getPort() < 0 ? ("https".equals(lower(uri.getScheme())) ? 443 : 80) : uri.getPort(); }
}
