package com.smartchef.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.speech.RecognizerIntent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;

// ════════════════════════════════════════════════════════════════════════
// SmartChef — Speech plugin
// Opens the dictation screen of whatever speech service the phone has and
// hands back the text. That screen belongs to the service, which holds the
// microphone permission itself: the app needs none for this. A phone
// without such a service (many without Google apps) reports unavailable.
// See frontend/src/lib/speechBridge.ts for the JS side.
// ════════════════════════════════════════════════════════════════════════

@CapacitorPlugin(name = "SmartChefSpeech")
public class SmartChefSpeechPlugin extends Plugin {

    @PluginMethod
    public void isAvailable(PluginCall call) {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        JSObject result = new JSObject();
        result.put("available", intent.resolveActivity(getContext().getPackageManager()) != null);
        call.resolve(result);
    }

    @PluginMethod
    public void recognize(PluginCall call) {
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, call.getString("language", ""));
        intent.putExtra(RecognizerIntent.EXTRA_PROMPT, call.getString("prompt", ""));
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        try {
            startActivityForResult(call, intent, "onRecognized");
        } catch (ActivityNotFoundException e) {
            call.reject("No speech recognition on this device", e);
        }
    }

    @ActivityCallback
    private void onRecognized(PluginCall call, ActivityResult result) {
        if (call == null) return;
        String text = "";
        if (result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            ArrayList<String> heard = result.getData().getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (heard != null && !heard.isEmpty() && heard.get(0) != null) text = heard.get(0);
        }
        JSObject answer = new JSObject();
        answer.put("text", text);
        call.resolve(answer);
    }
}
