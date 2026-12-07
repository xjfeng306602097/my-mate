package com.mymate.remote;

public final class ConnectionAddressTest {
    public static void main(String[] args) {
        assert ConnectionAddress.normalize(" https://PC.example.ts.net:443/ ", false).equals("https://pc.example.ts.net");
        assert ConnectionAddress.normalize("http://127.0.0.1:6375", true).equals("http://127.0.0.1:6375");
        for (String unsafe : new String[]{"http://pc.example.ts.net", "https://user:pass@pc.example.ts.net", "https://pc.example.ts.net/path", "https://pc.example.ts.net/?token=secret", "https://pc.example.ts.net/#secret", "https://pc.example.ts.net:0", "https://pc.example.ts.net:65536", "javascript:alert(1)", "file:///etc/passwd", "content://provider/file", "https://pc.example.ts.net\\@attacker.example", "https://pc.example.ts.net/%2f%2e%2e", "https://pc.example.ts.net%40attacker.example"}) {
            boolean rejected = false;
            try { ConnectionAddress.normalize(unsafe, false); } catch (IllegalArgumentException expected) { rejected = true; }
            assert rejected : unsafe;
        }
        try { ConnectionAddress.normalize("http://127.0.0.1:6375", false); throw new AssertionError("Release accepted HTTP"); } catch (IllegalArgumentException expected) {}
        try { ConnectionAddress.normalize("http://192.168.1.2:6375", true); throw new AssertionError("Debug accepted LAN HTTP"); } catch (IllegalArgumentException expected) {}
        String origin = "https://pc.example.ts.net";
        String invite = "#mymate-pair-" + "A".repeat(43);
        assert ConnectionAddress.httpsPairingPage("https://PC.example.ts.net:443/" + invite).equals(origin + "/" + invite);
        for (String unsafe : new String[]{"http://pc.example.ts.net/" + invite, origin + "/path" + invite, origin + "/?x=1" + invite,
                "https://attacker@pc.example.ts.net/" + invite, origin + "/#mymate-pair-short"}) {
            try { ConnectionAddress.httpsPairingPage(unsafe); throw new AssertionError("Accepted invalid HTTPS pairing page"); }
            catch (IllegalArgumentException expected) {}
        }
        assert ConnectionAddress.appPage(origin, origin + "/#sess_123");
        assert !ConnectionAddress.appPage(origin, origin + "/?auth=secret");
        assert !ConnectionAddress.appPage(origin, "https://pc.example.ts.net.attacker.example/");
        assert !ConnectionAddress.sameOrigin(origin, "https://attacker@pc.example.ts.net/");
        assert !ConnectionAddress.sameOrigin(origin, "http://pc.example.ts.net/");
        assert !ConnectionAddress.sameOrigin(origin, "https://pc.example.ts.net:444/");
        assert ConnectionAddress.artifact(origin, origin + "/remote/api/sessions/sess_1/artifacts/att_2/download");
        assert !ConnectionAddress.artifact(origin, origin + "/remote/api/sessions/sess_1/artifacts/../download");
        assert !ConnectionAddress.artifact(origin, origin + "/remote/api/sessions/sess_1/artifacts/att_2/download?redirect=https://evil");
        assert !ConnectionAddress.artifact(origin, "https://attacker.example/remote/api/sessions/sess_1/artifacts/att_2/download");
        System.out.println("Android remote URL, origin and artifact boundary checks passed.");
    }
}
