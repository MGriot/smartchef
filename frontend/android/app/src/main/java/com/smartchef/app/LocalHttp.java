package com.smartchef.app;

import java.io.IOException;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URL;

/** Where the app may speak unencrypted http: this device and the private
 *  networks it is on, and never with a password or key attached. */
final class LocalHttp {

    private LocalHttp() {}

    static void check(URL url, boolean hasCredentials) throws IOException {
        if (!"http".equalsIgnoreCase(url.getProtocol())) return;
        if (hasCredentials || url.getUserInfo() != null) {
            throw new IOException("Refusing to send a password or key over unencrypted http. Use https.");
        }
        // Every address the name stands for: any of them may be dialled.
        for (InetAddress address : InetAddress.getAllByName(url.getHost())) {
            if (!isLocal(address)) {
                throw new IOException("Unencrypted http is only allowed on the local network. Use https for " + url.getHost() + ".");
            }
        }
    }

    static boolean isLocal(InetAddress address) {
        // 127/8 and ::1; 169.254/16 and fe80::/10; 10/8, 172.16/12, 192.168/16.
        if (address.isLoopbackAddress() || address.isLinkLocalAddress() || address.isSiteLocalAddress()) return true;
        byte[] b = address.getAddress();
        if (address instanceof Inet6Address) return (b[0] & 0xfe) == 0xfc; // fc00::/7
        // 100.64/10: Tailscale and other private networks of that kind.
        return (b[0] & 0xff) == 100 && (b[1] & 0xc0) == 64;
    }
}
