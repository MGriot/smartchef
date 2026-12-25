package com.smartchef.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SafMirrorPlugin.class);
        registerPlugin(GitHttpPlugin.class);
        registerPlugin(SmartChefPrintPlugin.class);
        registerPlugin(SmartChefFilesPlugin.class);
        registerPlugin(SmartChefSpeechPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
