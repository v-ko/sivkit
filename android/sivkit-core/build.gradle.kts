plugins {
    alias(libs.plugins.kotlin.jvm)
}

group = "com.sivkit"
version = "0.16.0"

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    testImplementation(libs.junit)
}

fun registerParityTask(taskName: String, mainClassName: String) {
    tasks.register<JavaExec>(taskName) {
        group = "verification"
        classpath = sourceSets["test"].runtimeClasspath
        mainClass.set(mainClassName)
        val fixture = project.findProperty("fixture") as String?
        if (!fixture.isNullOrBlank()) {
            args(fixture)
        }
    }
}

registerParityTask("runHashParity", "com.sivkit.core.parity.HashParityMain")
registerParityTask("runPortableNamesParity", "com.sivkit.core.parity.PortableNamesParityMain")
registerParityTask("runSyncParity", "com.sivkit.core.parity.SyncParityMain")
