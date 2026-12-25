/* Lets the server move what goes from the mount into a synced folder.
 *
 * Files tries g_file_move() first, and copies if that is not possible between two file
 * systems. This takes the place of that function for local files and asks the program
 * cloud-mode. It is in C because Files calls it in other threads, where the Python of
 * the extensions would wait for the main thread. Loaded by extensions/cloud_move.py.
 */
#include <gio/gio.h>
#include <linux/magic.h>
#include <sys/vfs.h>

/* exit codes of "cloud-mode move" */
enum { MOVED = 0, NOT_MINE = 3, EXISTS = 4 };

typedef gboolean (*MoveFunc) (GFile *, GFile *, GFileCopyFlags, GCancellable *,
                              GFileProgressCallback, gpointer, GError **);

static MoveFunc original;
static char *program;

static gboolean
is_in_fuse (const char *path)
{
    g_autofree char *parent = g_path_get_dirname (path);
    struct statfs info;

    return statfs (parent, &info) == 0 && info.f_type == FUSE_SUPER_MAGIC;
}

static gboolean
move (GFile *source, GFile *destination, GFileCopyFlags flags, GCancellable *cancellable,
      GFileProgressCallback progress, gpointer data, GError **error)
{
    g_autofree char *from = g_file_get_path (source);
    g_autofree char *to = g_file_get_path (destination);
    g_autofree char *message = NULL;
    int status;

    if (from == NULL || to == NULL || (flags & G_FILE_COPY_OVERWRITE) ||
        !is_in_fuse (from) || is_in_fuse (to))
        return original (source, destination, flags, cancellable, progress, data, error);
    if (g_cancellable_set_error_if_cancelled (cancellable, error))
        return FALSE;

    char *command[] = { program, "move", from, to, NULL };
    if (!g_spawn_sync (NULL, command, NULL, G_SPAWN_STDERR_TO_DEV_NULL, NULL, NULL,
                       &message, NULL, &status, NULL) ||
        !WIFEXITED (status) || WEXITSTATUS (status) == NOT_MINE)
        return original (source, destination, flags, cancellable, progress, data, error);

    if (WEXITSTATUS (status) == MOVED)
        return TRUE;
    g_strstrip (message);
    g_set_error_literal (error, G_IO_ERROR,
                         WEXITSTATUS (status) == EXISTS ? G_IO_ERROR_EXISTS : G_IO_ERROR_FAILED,
                         *message ? message : "The cloud could not move it.");
    return FALSE;
}

/* Called once, by the main thread */
G_MODULE_EXPORT gboolean
cloud_move_install (const char *path)
{
    g_autoptr (GFile) file = g_file_new_for_path ("/");
    GFileIface *iface = G_FILE_GET_IFACE (file);

    if (original != NULL || iface->move == NULL || g_strcmp0 (G_OBJECT_TYPE_NAME (file), "GLocalFile") != 0)
        return FALSE;
    program = g_strdup (path);
    original = iface->move;
    iface->move = move;
    return TRUE;
}
