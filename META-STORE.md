# Putting Peiro on the Meta Horizon Store

Your game site: https://peiro-qi6x.onrender.com
The app info file Meta needs is already there: https://peiro-qi6x.onrender.com/manifest.webmanifest

You need a computer (Windows or Mac) for steps 2-5, and a Meta developer account (Meta requires an adult; a parent can own it).

1. Make a Meta developer account at https://developers.meta.com/horizon/ and create an app (type: Meta Horizon Store, web/PWA).
2. Install Node.js (https://nodejs.org), then in a terminal run:
   npm install --global @meta-quest/bubblewrap-cli
3. Make a new empty folder, open a terminal in it, and run:
   bubblewrap init --manifest=https://peiro-qi6x.onrender.com/manifest.webmanifest --metaquest
   - Let it install the JDK and Android SDK when it asks.
   - App mode: immersive
   - Package id: something like com.yourname.peiro (never change it later)
   - Say yes to creating a signing key. Write down the passwords and keep the .keystore file safe forever; every update needs it.
4. Run:  keytool -list -v -keystore android.keystore -alias android
   Copy the SHA256 line, then run:  bubblewrap fingerprint add <that SHA256>
   This makes an assetlinks.json file. Send it to Claude so it can be put on the site at /.well-known/assetlinks.json.
5. Open app/build.gradle and set targetSdk = 34. If you see jcenter() anywhere, change it to mavenCentral(). Then run:
   bubblewrap build
   You get app-release-signed.apk.
6. Upload that APK in the Meta developer dashboard, fill in the store page (pictures, description, age rating) and submit for review.
