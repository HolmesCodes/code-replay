package recorder

import java.nio.file.AccessDeniedException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.PosixFilePermissions

/** Restrict newly created storage on POSIX. Leave existing user permissions and Windows ACLs alone. */
internal fun Path.privateAttributes(directory: Boolean = false): Array<FileAttribute<*>> =
    if ("posix" in fileSystem.supportedFileAttributeViews()) {
        val mode = if (directory) "rwx------" else "rw-------"
        arrayOf(PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString(mode)))
    } else emptyArray()

/** Scanners can briefly hold an exclusive handle on a completed file on Windows. Worker thread only. */
internal inline fun <T> retryFileAccess(operation: () -> T): T {
    for (delay in longArrayOf(40, 100, 200)) {
        try {
            return operation()
        } catch (_: AccessDeniedException) {
            Thread.sleep(delay)
        }
    }
    return operation()
}
