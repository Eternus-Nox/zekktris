plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.google.services)
}

android {
    namespace = "com.zekktris"
    compileSdk = 36

    defaultConfig {
        // Not com.zekktris.app: that was the wrapper around the web app that
        // came before, and it may still be installed next to this one.
        applicationId = "com.zekktris.android"
        minSdk = 26
        targetSdk = 36
        // Bumped when a build is published to /desktop/updates. Sideloaded
        // APKs don't auto-update, but Android refuses to install an older code
        // over a newer one, and it is the only way to tell two builds apart.
        versionCode = 8
        versionName = "5.0"
    }

    buildTypes {
        // What people get. A debug build lets anybody with a cable and the open
        // phone copy the app's files out, and Android runs it slower.
        release {
            isMinifyEnabled = false
            // The key every version so far was signed with: with another one
            // nobody could install it over the app they have.
            signingConfig = signingConfigs.getByName("debug")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    buildFeatures {
        compose = true
    }

    // A release build would otherwise run Android's "lint", which this project
    // has never used and which fetches itself from the internet.
    lint {
        checkReleaseBuilds = false
    }

    // Kotlin sources live under src/main/kotlin (JVM unit tests: src/test/kotlin).
    sourceSets["main"].java.srcDirs("src/main/kotlin")
    sourceSets["test"].java.srcDirs("src/test/kotlin")
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.ui)
    implementation(libs.androidx.ui.graphics)
    implementation(libs.androidx.ui.tooling.preview)
    implementation(libs.androidx.material3)
    implementation(libs.androidx.material.icons.extended)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.ktor.client.core)
    implementation(libs.ktor.client.okhttp)
    implementation(libs.ktor.client.content.negotiation)
    implementation(libs.ktor.serialization.kotlinx.json)
    implementation(libs.ktor.client.websockets)
    implementation(libs.ktor.client.logging)
    implementation(libs.coil.compose)
    implementation(libs.coil.gif)
    implementation(libs.livekit.android)
    implementation(libs.zxing.core)
    implementation(libs.media3.exoplayer)
    implementation(libs.media3.ui)
    implementation(libs.media3.transformer)
    implementation(libs.media3.effect)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services)
    implementation(libs.androidx.biometric)
    implementation(libs.androidx.fragment.ktx)
    // Firebase Cloud Messaging — the BoM keeps messaging in lockstep.
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)
    debugImplementation(libs.androidx.ui.tooling)
    // Host-JVM tests of pure logic (./gradlew :app:testDebugUnitTest).
    testImplementation(libs.junit)
}
