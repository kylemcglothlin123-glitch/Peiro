package com.peiro.vr;

import static org.junit.Assert.*;
import static org.robolectric.Shadows.shadowOf;

import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.os.*;
import androidx.test.core.app.ApplicationProvider;
import org.junit.*;
import org.junit.runner.RunWith;
import org.robolectric.*;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.*;
import org.robolectric.shadows.*;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
@GraphicsMode(GraphicsMode.Mode.LEGACY)
@SQLiteMode(SQLiteMode.Mode.LEGACY)
public class LauncherActivityTest {
    static final String CHROME = "com.android.chrome", QUEST = "com.oculus.browser";
    static final String TAB_SERVICE = "android.support.customtabs.action.CustomTabsService";

    /** What the app did before: Meta's launcher with nothing changed. */
    public static class OldLauncher extends com.meta.androidbrowserhelper.trusted.LauncherActivity {}

    /** A phone whose browser accepts the connection but never answers. */
    public static class SilentBrowser extends LauncherActivity {
        @Override public boolean bindService(Intent i, ServiceConnection c, int f) { return true; }
        @Override public void unbindService(ServiceConnection c) {}
    }

    ShadowPackageManager pm;
    ShadowApplication app;

    @Before public void setUp() {
        pm = shadowOf(ApplicationProvider.getApplicationContext().getPackageManager());
        app = shadowOf((android.app.Application) ApplicationProvider.getApplicationContext());
        ReflectionHelpers.setStaticField(Build.class, "MANUFACTURER", "motorola");
        ReflectionHelpers.setStaticField(com.meta.androidbrowserhelper.trusted.LauncherActivity.class, "sLauncherActivitiesAlive", 0);
        // FileProvider remembers the previous test's temporary folders
        ((java.util.Map<?, ?>) ReflectionHelpers.getStaticField(androidx.core.content.FileProvider.class, "sCache")).clear();
    }

    void browser(String pkg, boolean twa) throws Exception {
        PackageInfo pi = new PackageInfo();
        pi.packageName = pkg; pi.versionCode = 700000000;
        pi.applicationInfo = new ApplicationInfo(); pi.applicationInfo.packageName = pkg;
        pi.signingInfo = org.robolectric.shadow.api.Shadow.newInstanceOf(SigningInfo.class);
        shadowOf(pi.signingInfo).setSignatures(new Signature[] {new Signature("00")});
        pm.installPackage(pi);
        ComponentName act = new ComponentName(pkg, pkg + ".Main");
        ActivityInfo ai = new ActivityInfo(); ai.packageName = pkg; ai.name = act.getClassName(); ai.applicationInfo = pi.applicationInfo; ai.exported = true;
        pm.addOrUpdateActivity(ai);
        for (String scheme : new String[] {"http", "https"}) {
            IntentFilter f = new IntentFilter(Intent.ACTION_VIEW);
            f.addCategory(Intent.CATEGORY_BROWSABLE); f.addCategory(Intent.CATEGORY_DEFAULT); f.addDataScheme(scheme);
            pm.addIntentFilterForActivity(act, f);
        }
        if (twa) {
            ComponentName svc = new ComponentName(pkg, pkg + ".Tabs");
            ServiceInfo si = new ServiceInfo(); si.packageName = pkg; si.name = svc.getClassName(); si.applicationInfo = pi.applicationInfo; si.exported = true;
            pm.addOrUpdateService(si);
            IntentFilter f = new IntentFilter(TAB_SERVICE);
            f.addCategory("androidx.browser.trusted.category.TrustedWebActivities");
            pm.addIntentFilterForService(svc, f);
        }
    }

    /** A browser tab service that accepts every session (or none). */
    static class Tabs extends android.support.customtabs.ICustomTabsService.Stub {
        final boolean ok; Tabs(boolean ok) { this.ok = ok; }
        public boolean warmup(long f) { return true; }
        public boolean newSession(android.support.customtabs.ICustomTabsCallback c) { return ok; }
        public boolean newSessionWithExtras(android.support.customtabs.ICustomTabsCallback c, Bundle e) { return ok; }
        public boolean mayLaunchUrl(android.support.customtabs.ICustomTabsCallback c, Uri u, Bundle e, java.util.List<Bundle> l) { return true; }
        public Bundle extraCommand(String n, Bundle a) { return null; }
        public boolean updateVisuals(android.support.customtabs.ICustomTabsCallback c, Bundle b) { return true; }
        public boolean requestPostMessageChannel(android.support.customtabs.ICustomTabsCallback c, Uri o) { return true; }
        public boolean requestPostMessageChannelWithExtras(android.support.customtabs.ICustomTabsCallback c, Uri o, Bundle e) { return true; }
        public int postMessage(android.support.customtabs.ICustomTabsCallback c, String m, Bundle e) { return 0; }
        public boolean validateRelationship(android.support.customtabs.ICustomTabsCallback c, int r, Uri o, Bundle e) { return true; }
        public boolean receiveFile(android.support.customtabs.ICustomTabsCallback c, Uri u, int p, Bundle e) { return true; }
    }

    void connects(String pkg, boolean ok) {
        Intent i = new Intent(TAB_SERVICE).setPackage(pkg);
        app.setComponentNameAndServiceForBindServiceForIntent(i, new ComponentName(pkg, pkg + ".Tabs"), new Tabs(ok));
        ComponentName direct = new ComponentName(pkg, "org.chromium.chrome.browser.customtabs.CustomTabsConnectionService");
        app.setComponentNameAndServiceForBindServiceForIntent(new Intent().setComponent(direct), direct, new Tabs(ok));
    }

    <T extends android.app.Activity> ActivityController<T> open(Class<T> c, String url) {
        Intent i = new Intent(Intent.ACTION_MAIN).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        i.setClass(ApplicationProvider.getApplicationContext(), c);
        if (url != null) i.setData(Uri.parse(url));
        ActivityController<T> a = Robolectric.buildActivity(c, i).setup();
        shadowOf(Looper.getMainLooper()).idle();
        return a;
    }

    /** Registers a test activity with the same settings as the real one. */
    void declare(Class<?> c) throws Exception {
        Context x = ApplicationProvider.getApplicationContext();
        ActivityInfo i = x.getPackageManager().getActivityInfo(new ComponentName(x, LauncherActivity.class), PackageManager.GET_META_DATA);
        i.name = c.getName();
        pm.addOrUpdateActivity(i);
    }

    void later() { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(30)); }

    @Test public void before_phoneStaysOnSplashForever() throws Exception {
        browser(CHROME, true); connects(CHROME, true);
        // the Quest browser is not on this phone, so connecting to it fails
        app.declareActionUnbindable(TAB_SERVICE);
        app.declareComponentUnbindable(new ComponentName(QUEST, "org.chromium.chrome.browser.customtabs.CustomTabsConnectionService"));
        declare(OldLauncher.class);
        ActivityController<OldLauncher> a = open(OldLauncher.class, null);
        later();
        assertNull(app.getNextStartedActivity());
        assertFalse(a.get().isFinishing());
    }

    @Test public void phoneWithChrome_opensFullScreen() throws Exception {
        browser(CHROME, true); connects(CHROME, true);
        ActivityController<LauncherActivity> a = open(LauncherActivity.class, null);
        Intent i = app.getNextStartedActivity();
        assertNotNull("nothing opened", i);
        assertEquals("https://peiro-qi6x.onrender.com/?src=quest", i.getDataString());
        assertEquals(CHROME, i.getPackage());
        assertTrue(i.getBooleanExtra("android.support.customtabs.extra.LAUNCH_AS_TRUSTED_WEB_ACTIVITY", false));
        later();
        assertNull("opened twice", app.getNextStartedActivity());
        // back out of the game: splash closes
        a.pause().stop().restart();
        assertTrue(a.get().isFinishing());
        a.destroy();
    }

    @Test public void chromeRefusesSession_opensNormalPage() throws Exception {
        browser(CHROME, true); connects(CHROME, false);
        open(LauncherActivity.class, null); plain(CHROME, "https://peiro-qi6x.onrender.com/?src=quest");
    }

    @Test public void chromeNeverAnswers_opensNormalPageAfterTimeout() throws Exception {
        browser(CHROME, true);
        declare(SilentBrowser.class);
        open(SilentBrowser.class, null);
        assertNull(app.getNextStartedActivity());
        later();
        plain(CHROME, "https://peiro-qi6x.onrender.com/?src=quest");
    }

    @Test public void chromeCannotConnect_opensNormalPage() throws Exception {
        browser(CHROME, true); app.declareActionUnbindable(TAB_SERVICE);
        open(LauncherActivity.class, null).pause().stop().destroy();
        plain(CHROME, "https://peiro-qi6x.onrender.com/?src=quest");
    }

    @Test public void basicBrowser_opensNormalPageAndKeepsLink() throws Exception {
        browser("org.basic", false);
        open(LauncherActivity.class, "https://peiro-qi6x.onrender.com/?lobby=abc");
        plain("org.basic", "https://peiro-qi6x.onrender.com/?lobby=abc");
    }

    void plain(String pkg, String url) {
        Intent i = app.getNextStartedActivity();
        assertNotNull("nothing opened", i);
        assertEquals(url, i.getDataString());
        assertEquals(pkg, i.getPackage());
        assertFalse(i.hasExtra("android.support.customtabs.extra.LAUNCH_AS_TRUSTED_WEB_ACTIVITY"));
        later();
        assertNull("opened twice", app.getNextStartedActivity());
    }

    @Test public void questStillOpensVrInQuestBrowser() throws Exception {
        ReflectionHelpers.setStaticField(Build.class, "MANUFACTURER", "Oculus");
        browser(QUEST, true); connects(QUEST, true);
        quest(open(LauncherActivity.class, null));
    }

    @Test public void questBrowserPresent_isTreatedAsQuest() throws Exception {
        browser(QUEST, true); browser(CHROME, true); connects(QUEST, true); connects(CHROME, true);
        quest(open(LauncherActivity.class, null));
    }

    void quest(ActivityController<LauncherActivity> a) throws Exception {
        a.get().onEnterAnimationComplete();
        Intent i = null;
        for (int n = 0; n < 50 && i == null; n++) {
            Thread.sleep(20);
            shadowOf(Looper.getMainLooper()).idle();
            i = app.getNextStartedActivity();
        }
        assertNotNull("nothing opened", i);
        assertEquals(new ComponentName(QUEST, "com.oculus.browser.WebXRCustomTabActivity"), i.getComponent());
        assertEquals("https://peiro-qi6x.onrender.com/?src=quest", i.getDataString());
    }
}
