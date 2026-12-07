package com.mymate.remote;

import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/** Negotiates one WebRTC offer. The TLS identity comes from the QR for this PC. */
final class LanOfferClient {
    private static final int MAX_BYTES = 96 * 1024;

    private LanOfferClient() {}

    static String exchange(String target, String fingerprint, String message) throws Exception {
        URI uri = new URI(target);
        if (!"https".equals(uri.getScheme()) || !isPrivateIpv4(uri.getHost()) || uri.getPort() < 1 || uri.getPort() > 65535
                || uri.getUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null
                || !uri.getRawPath().matches("/v1/phone/[A-Za-z0-9_-]{43}") || !fingerprint.matches("[A-Za-z0-9_-]{43}")) {
            throw new IllegalArgumentException("Invalid local signaling endpoint");
        }
        byte[] body = message.getBytes(StandardCharsets.UTF_8);
        if (body.length > MAX_BYTES) throw new IllegalArgumentException("Signal is too large");
        byte[] expected = Base64.decode(fingerprint, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[] { new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("Unexpected client certificate");
            }
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length != 1) throw new CertificateException("Unexpected desktop certificate chain");
                chain[0].checkValidity();
                try {
                    byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    if (!MessageDigest.isEqual(expected, actual)) throw new CertificateException("Desktop certificate changed");
                } catch (java.security.NoSuchAlgorithmException error) {
                    throw new CertificateException(error);
                }
            }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        } }, null);
        HttpsURLConnection connection = (HttpsURLConnection) uri.toURL().openConnection(Proxy.NO_PROXY);
        try {
            connection.setSSLSocketFactory(tls.getSocketFactory());
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(6_000);
            connection.setReadTimeout(55_000);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setDoOutput(true);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) { output.write(body); }
            int code = connection.getResponseCode();
            if (code == 429) return "{\"type\":\"busy\"}";
            if (code != 200) return "{\"type\":\"offline\"}";
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    if (output.size() + read > MAX_BYTES) throw new IOException("Signal is too large");
                    output.write(buffer, 0, read);
                }
                return new String(output.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally { connection.disconnect(); }
    }

    private static boolean isPrivateIpv4(String host) {
        if (host == null || !host.matches("(?:[0-9]{1,3}\\.){3}[0-9]{1,3}")) return false;
        String[] parts = host.split("\\.");
        for (String part : parts) if (Integer.parseInt(part) > 255) return false;
        int first = Integer.parseInt(parts[0]), second = Integer.parseInt(parts[1]);
        return first == 10 || first == 172 && second >= 16 && second <= 31 || first == 192 && second == 168;
    }
}
