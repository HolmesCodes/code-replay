import java.security.MessageDigest
import java.util.HexFormat
import org.jetbrains.intellij.platform.gradle.TestFrameworkType
import org.jetbrains.intellij.platform.gradle.tasks.VerifyPluginTask.FailureLevel

plugins {
    id("org.jetbrains.kotlin.jvm") version "2.1.21"
    id("org.jetbrains.intellij.platform") version "2.13.1"
}

group = "dev.codereplay"
version = "2.3.0"

kotlin {
    jvmToolchain(21)
}

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

val localRuntime = providers.gradleProperty("localJbr")

// Do not also download the platform default runtime when a local JBR was explicitly selected.
if (localRuntime.isPresent) {
    configurations.named("jetbrainsRuntime") { exclude(group = "com.jetbrains", module = "jbr") }
}

dependencies {
    testImplementation(kotlin("test-junit"))
    intellijPlatform {
        // Build against the oldest supported platform. No language plugin is required.
        create("IC", "2025.1") { useInstaller = false }
        if (localRuntime.isPresent) jetbrainsRuntimeLocal(localRuntime.get())
        testFramework(TestFrameworkType.Platform)
    }
}

// A checkout can build the plugin without Node, but stale generated assets must fail the build.
val verifyBundledPlayer by tasks.registering {
    group = "verification"
    description = "Check that the offline player matches all of its source files"
    val root = layout.projectDirectory
    val manifest = root.file("player/manifest.sha256")
    val sources = files(
        fileTree("player") { include("*.mjs", "*.css", "*.html") },
        "LICENSE", "package-lock.json", "src/main/resources/META-INF/pluginIcon_dark.svg",
        "player.html", "THIRD_PARTY_NOTICES.md"
    )
    inputs.file(manifest)
    inputs.files(sources).withPathSensitivity(PathSensitivity.RELATIVE)
    doLast {
        val digest = MessageDigest.getInstance("SHA-256")
        val actual = sources.files.map { file ->
            val relative = file.relativeTo(root.asFile).invariantSeparatorsPath
            val hash = HexFormat.of().formatHex(digest.digest(file.readBytes()))
            "$hash  $relative"
        }
        check(actual.sorted() == manifest.asFile.readLines().sorted()) {
            "Offline player is out of date. Run npm ci --ignore-scripts and npm run build."
        }
    }
}

tasks.processResources {
    dependsOn(verifyBundledPlayer)
    from("player.html")
    from(listOf("LICENSE", "THIRD_PARTY_NOTICES.md", "PRIVACY.md")) { into("META-INF") }
}

// Generate with the production writer. Keep real user histories out of tests and build artifacts.
val compatibilitySample by tasks.registering(JavaExec::class) {
    group = "verification"
    description = "Create a synthetic backup spanning three plugin releases"
    dependsOn(tasks.testClasses)
    classpath = sourceSets.test.get().runtimeClasspath
    mainClass = "recorder.CompatibilityProbe"
    // The production writer, backup and restore run with only the JVM available.
    maxHeapSize = "32m"
    environment("PATH", layout.buildDirectory.dir("no-external-tools").get().asFile.absolutePath)
    val sample = layout.buildDirectory.file("compatibility/upgrade.zip")
    outputs.file(sample)
    args(sample.get().asFile.absolutePath)
}

tasks.check { dependsOn(compatibilitySample) }

val localIde = providers.gradleProperty("verifyIdePath")
intellijPlatform {
    buildSearchableOptions = false
    pluginConfiguration {
        name = "Code Replay"
        ideaVersion {
            sinceBuild = "251"
            untilBuild = provider { null }
        }
        changeNotes = """
            <ul>
              <li>Exclude individual files and limit optional keystrokes to the focused project editor.</li>
              <li>Back up recordings and the offline player to a verified ZIP. Restore from the IDE.</li>
              <li>Open complete blocks from an interrupted recording without changing the original file.</li>
              <li>Keep the v2 format and preserve older file histories during updates.</li>
              <li>Trim and join clips on the timeline before exporting a video. Source logs stay intact.</li>
              <li>Choose a project log alone or keep separate file histories too.</li>
            </ul>
        """.trimIndent()
    }
    pluginVerification {
        failureLevel = listOf(
            FailureLevel.COMPATIBILITY_PROBLEMS,
            FailureLevel.INTERNAL_API_USAGES,
            FailureLevel.MISSING_DEPENDENCIES,
            FailureLevel.INVALID_PLUGIN
        )
        ides {
            if (localIde.isPresent) local(localIde.get())
            else {
                create("CL", "2025.1")
                create("CL", "2026.2.1")
            }
        }
    }
}
