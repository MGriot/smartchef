package com.smartchef.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.net.InetAddress;
import java.net.URL;
import org.junit.Test;

public class LocalHttpTest {

    @Test
    public void tellsPrivateNetworksFromTheInternet() throws Exception {
        String[] local = { "127.0.0.1", "10.0.2.2", "172.16.0.1", "172.31.255.1", "192.168.1.13", "169.254.1.1", "100.64.0.1", "100.127.0.1", "::1", "fe80::1", "fd12::1" };
        String[] open = { "8.8.8.8", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1", "11.0.0.1", "2001:4860:4860::8888" };
        for (String a : local) assertEquals(a, true, LocalHttp.isLocal(InetAddress.getByName(a)));
        for (String a : open) assertEquals(a, false, LocalHttp.isLocal(InetAddress.getByName(a)));
    }

    @Test
    public void allowsHttpOnlyLocallyAndWithoutCredentials() throws Exception {
        LocalHttp.check(new URL("http://192.168.1.13:11434/api/chat"), false);
        LocalHttp.check(new URL("https://8.8.8.8/"), true);
        assertThrows(IOException.class, () -> LocalHttp.check(new URL("http://8.8.8.8/"), false));
        assertThrows(IOException.class, () -> LocalHttp.check(new URL("http://192.168.1.13/"), true));
        assertThrows(IOException.class, () -> LocalHttp.check(new URL("http://me:secret@192.168.1.13/"), false));
    }
}
