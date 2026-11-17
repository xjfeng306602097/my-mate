#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static const uint64_t read_access = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
static const uint64_t file_access = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE;
static const uint64_t write_access = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR
  | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE
  | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO
  | LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER;

static void fail(const char *operation) {
  fprintf(stderr, "Native sandbox refused execution: %s: %s\n", operation, strerror(errno));
  exit(125);
}

static void allow_path(int ruleset, const char *pathname, uint64_t access, int optional) {
  int fd = open(pathname, O_PATH | O_CLOEXEC);
  if (fd < 0) { if (optional && errno == ENOENT) return; fail(pathname); }
  struct stat st;
  if (fstat(fd, &st)) fail("stat sandbox rule");
  struct landlock_path_beneath_attr rule = { .allowed_access = S_ISDIR(st.st_mode) ? access : access & file_access, .parent_fd = fd };
  if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) fail(pathname);
  close(fd);
}

int main(int argc, char **argv) {
  int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (argc == 2 && !strcmp(argv[1], "--probe")) {
    printf("{\"implementation\":\"landlock\",\"abi\":%d,\"required_abi\":3,\"available\":%s}\n", abi, abi >= 3 ? "true" : "false");
    return 0;
  }
  if (argc < 5 || strcmp(argv[1], "--workspace") || strcmp(argv[3], "--")) {
    fputs("Usage: my-mate-sandbox --probe | --workspace <private workspace> -- <executable> [args...]\n", stderr);
    return 125;
  }
  /* ABI 1/2 cannot constrain truncate(2), including O_RDONLY|O_TRUNC.
     Never silently weaken the requested filesystem boundary on old kernels. */
  if (abi < 3) { errno = ENOTSUP; fail("Landlock ABI 3 or later is required"); }
  char *workspace = realpath(argv[2], NULL);
  if (!workspace) fail("workspace realpath");
  const char *denied[] = {"/", "/app", "/usr", "/bin", "/lib", "/lib64", "/etc", "/proc", "/dev", "/home", "/tmp"};
  for (size_t i = 0; i < sizeof(denied)/sizeof(denied[0]); i++) {
    if (!strcmp(workspace, denied[i])) { errno = EINVAL; fail("workspace is not a private execution directory"); }
  }
  struct landlock_ruleset_attr rules = { .handled_access_fs = write_access | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK };
  int ruleset = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
  if (ruleset < 0) fail("create Landlock ruleset");
  const char *runtime[] = {"/usr", "/bin", "/lib", "/lib64", "/etc", "/app", "/proc", "/home/node", "/skill", "/input.json"};
  for (size_t i = 0; i < sizeof(runtime)/sizeof(runtime[0]); i++) allow_path(ruleset, runtime[i], read_access, 1);
  allow_path(ruleset, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE, 0);
  allow_path(ruleset, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE, 0);
  char temporary[] = "/tmp/my-mate-sandbox-XXXXXX";
  if (!mkdtemp(temporary)) fail("create private temporary directory");
  allow_path(ruleset, temporary, write_access, 0);
  setenv("TMPDIR", temporary, 1);
  setenv("TMP", temporary, 1);
  setenv("TEMP", temporary, 1);
  char state[256];
  if (!getenv("CODEX_HOME")) {
    snprintf(state, sizeof(state), "%s/codex", temporary);
    if (mkdir(state, 0700)) fail("create private Codex state");
    setenv("CODEX_HOME", state, 1);
  }
  if (!getenv("CLAUDE_CONFIG_DIR")) {
    snprintf(state, sizeof(state), "%s/claude", temporary);
    if (mkdir(state, 0700)) fail("create private Claude state");
    setenv("CLAUDE_CONFIG_DIR", state, 1);
  }
  allow_path(ruleset, "/home/node/.npm", write_access, 1);
  allow_path(ruleset, workspace, write_access, 0);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) fail("set no_new_privs");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0)) fail("enforce Landlock ruleset");
  close(ruleset);
  char *cwd = getcwd(NULL, 0);
  size_t length = strlen(workspace);
  if (!cwd || strncmp(cwd, workspace, length) || (cwd[length] && cwd[length] != '/')) { errno = EACCES; fail("working directory is outside the private workspace"); }
  free(cwd);
  free(workspace);
  execvp(argv[4], &argv[4]);
  fail("exec sandboxed process");
}
