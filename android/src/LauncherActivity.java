// Portions (c) Meta Platforms, Inc. and affiliates.
/*
 * Copyright 2020 Google Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package com.peiro.vr;

import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.widget.ImageView;
import android.widget.Toast;

import androidx.browser.customtabs.CustomTabsCallback;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsServiceConnection;
import androidx.browser.customtabs.CustomTabsSession;
import androidx.browser.trusted.TrustedWebActivityIntentBuilder;

import com.meta.androidbrowserhelper.trusted.TwaProviderPicker;

/**
 * On a Quest headset Meta's launcher opens the game in the Quest browser, in VR.
 *
 * That launcher only knows the Quest browser: on a phone it waits for it forever behind the splash
 * screen. So on every other device the game is opened in the device's own browser instead: full screen
 * when the browser supports it (Chrome does), otherwise as a normal browser page.
 */
public class LauncherActivity
        extends com.meta.androidbrowserhelper.trusted.LauncherActivity {
    private static final String TAG = "PeiroLauncher";
    private static final String QUEST_BROWSER = "com.oculus.browser";
    /** The key Meta's launcher uses to remember that the game is already open. */
    private static final String LAUNCHED_KEY =
            "android.support.customtabs.trusted.BROWSER_WAS_LAUNCHED_KEY";
    private static final long BROWSER_TIMEOUT_MS = 4000;

    private final Handler mHandler = new Handler(Looper.getMainLooper());
    private CustomTabsServiceConnection mConnection;
    private boolean mOpened;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    @Override
    protected boolean shouldLaunchImmediately() {
        if (isQuest()) return true;
        openOnPhone();
        return false;
    }

    private boolean isQuest() {
        if ("Oculus".equalsIgnoreCase(Build.MANUFACTURER) || "Meta".equalsIgnoreCase(Build.MANUFACTURER)) {
            return true;
        }
        try {
            getPackageManager().getPackageInfo(QUEST_BROWSER, 0);
            return true;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private void openOnPhone() {
        ImageView splash = new ImageView(this);
        splash.setImageResource(R.drawable.splash);
        splash.setScaleType(ImageView.ScaleType.CENTER);
        splash.setBackgroundColor(getResources().getColor(R.color.backgroundColor));
        setContentView(splash);

        final Uri url = getLaunchingUrl();
        final TwaProviderPicker.Action browser = TwaProviderPicker.pickProvider(getPackageManager());
        if (browser.launchMode != TwaProviderPicker.LaunchMode.TRUSTED_WEB_ACTIVITY) {
            openInBrowser(url, browser.provider);
            return;
        }
        mConnection = new CustomTabsServiceConnection() {
            @Override
            public void onCustomTabsServiceConnected(ComponentName name, CustomTabsClient client) {
                if (mOpened || isFinishing()) return;
                try {
                    client.warmup(0L);
                    CustomTabsSession session = client.newSession(new CustomTabsCallback());
                    if (session != null) {
                        new TrustedWebActivityIntentBuilder(url).build(session)
                                .launchTrustedWebActivity(LauncherActivity.this);
                        opened();
                        return;
                    }
                } catch (RuntimeException e) {
                    Log.w(TAG, "Full screen launch failed", e);
                }
                openInBrowser(url, browser.provider);
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {}
        };
        boolean connecting = CustomTabsClient.bindCustomTabsService(this, browser.provider, mConnection);
        if (!connecting) {
            openInBrowser(url, browser.provider);
            return;
        }
        // never leave the player looking at the splash screen
        mHandler.postDelayed(() -> openInBrowser(url, browser.provider), BROWSER_TIMEOUT_MS);
    }

    /**
     * Opens a normal browser page. The browser is always named, because this app also handles links to
     * the game's address and would otherwise open itself again.
     */
    private void openInBrowser(Uri url, String browserPackage) {
        if (mOpened || isFinishing()) return;
        Intent intent;
        if (browserPackage != null) {
            intent = new Intent(Intent.ACTION_VIEW, url)
                    .addCategory(Intent.CATEGORY_BROWSABLE)
                    .setPackage(browserPackage);
        } else {
            intent = Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER)
                    .setData(url);
        }
        try {
            startActivity(intent);
        } catch (RuntimeException e) {
            Log.e(TAG, "No browser could open the game", e);
            Toast.makeText(this, R.string.noBrowser, Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        opened();
    }

    private void opened() {
        mOpened = true;
        mHandler.removeCallbacksAndMessages(null);
    }

    @Override
    protected void onRestart() {
        super.onRestart();
        // the player left the game: close the splash screen behind it too
        if (mOpened) finish();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (mOpened) outState.putBoolean(LAUNCHED_KEY, true);
    }

    @Override
    protected void onDestroy() {
        mHandler.removeCallbacksAndMessages(null);
        if (mConnection != null) {
            unbindService(mConnection);
            mConnection = null;
        }
        super.onDestroy();
    }
}
