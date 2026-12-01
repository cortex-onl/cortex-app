/* script stand-in: run the command on a pty. After the worker publishes the
   shell, kill that shell and leave it unreaped so it stays a zombie. */
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif

static volatile sig_atomic_t asked_to_stop;
static int saw_marker;
static char tail[64];
static size_t tail_len;

static void on_stop(int signo) {
  (void)signo;
  asked_to_stop = 1;
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static char *command_from(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "-qfec") == 0 && i + 1 < argc) return argv[i + 1];
    if (strcmp(argv[i], "-c") == 0 && i + 1 < argc) return argv[i + 1];
  }
  return NULL;
}

static void note_output(const char *buf, size_t n) {
  for (size_t i = 0; i < n; i++) {
    if (tail_len + 1 >= sizeof tail) {
      memmove(tail, tail + 1, sizeof tail - 2);
      tail_len = sizeof tail - 2;
    }
    tail[tail_len++] = buf[i];
    tail[tail_len] = '\0';
    if (strstr(tail, "cortex-pty:")) saw_marker = 1;
  }
}

static int write_all(int fd, const char *buf, size_t n) {
  size_t off = 0;
  while (off < n) {
    ssize_t wrote = write(fd, buf + off, n - off);
    if (wrote < 0 && errno == EINTR) continue;
    if (wrote < 0) return -1;
    off += (size_t)wrote;
  }
  return 0;
}

/* 1: would block, 0: EOF, -1: error. */
static int drain(int from, int to, int scan) {
  char buf[4096];
  for (;;) {
    ssize_t n = read(from, buf, sizeof buf);
    if (n > 0) {
      if (scan) note_output(buf, (size_t)n);
      if (write_all(to, buf, (size_t)n) < 0) return -1;
      continue;
    }
    if (n == 0) return 0;
    if (errno == EINTR) continue;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return 1;
    if (errno == EIO) return 0;
    return -1;
  }
}

#if defined(__linux__)
static unsigned long long parent_wchar(void) {
  char path[64];
  FILE *file;
  char line[192];
  unsigned long long value = 0;
  snprintf(path, sizeof path, "/proc/%d/io", (int)getppid());
  file = fopen(path, "re");
  if (!file) return 0;
  while (fgets(line, sizeof line, file)) {
    if (sscanf(line, "wchar: %llu", &value) == 1) break;
  }
  fclose(file);
  return value;
}

static int worker_published(unsigned long long baseline) {
  /* The startup record is much larger than the worker's incidental writes. */
  return saw_marker && parent_wchar() >= baseline + 32;
}
#elif defined(__APPLE__)
static int extra_children(pid_t worker, pid_t self) {
  FILE *pipe;
  int pid, ppid, found = 0;
  pipe = popen("/bin/ps -ax -o pid= -o ppid=", "r");
  if (!pipe) return -1;
  while (fscanf(pipe, "%d %d", &pid, &ppid) == 2) {
    if (ppid == (int)worker && pid != (int)self) found++;
  }
  pclose(pipe);
  return found;
}
#endif

int main(int argc, char **argv) {
  char *command = command_from(argc, argv);
  int master = -1;
  pid_t child;
  struct sigaction action;
  long long start;
  int released = 0;
  int master_open = 1;
  int stdin_open = 1;
  long long hold_until = 0;
#if defined(__linux__)
  unsigned long long baseline;
#elif defined(__APPLE__)
  int saw_helper = 0;
#endif
  if (!command) return 64;
  child = forkpty(&master, NULL, NULL, NULL);
  if (child < 0) return 65;
  if (child == 0) {
    execl("/bin/sh", "sh", "-c", command, (char *)NULL);
    _exit(127);
  }
  memset(&action, 0, sizeof action);
  action.sa_handler = on_stop;
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGINT, &action, NULL);
  signal(SIGPIPE, SIG_IGN);
  int flags = fcntl(master, F_GETFL, 0);
  if (flags >= 0) fcntl(master, F_SETFL, flags | O_NONBLOCK);
  flags = fcntl(STDIN_FILENO, F_GETFL, 0);
  if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);
#if defined(__linux__)
  baseline = parent_wchar();
#endif
  start = now_ms();
  while (!asked_to_stop) {
    fd_set readfds;
    struct timeval tv;
    int ready;
    int maxfd = STDIN_FILENO;
    FD_ZERO(&readfds);
    if (master_open) {
      FD_SET(master, &readfds);
      if (master > maxfd) maxfd = master;
    }
    if (stdin_open) FD_SET(STDIN_FILENO, &readfds);
    tv.tv_sec = 0;
    tv.tv_usec = 10000;
    ready = select(maxfd + 1, &readfds, NULL, NULL, &tv);
    if (ready < 0 && errno != EINTR) break;
    if (ready > 0 && master_open && FD_ISSET(master, &readfds)) {
      int result = drain(master, STDOUT_FILENO, 1);
      if (result < 0) break;
      if (result == 0) master_open = 0;
    }
    if (ready > 0 && stdin_open && FD_ISSET(STDIN_FILENO, &readfds)) {
      int result = drain(STDIN_FILENO, master, 0);
      if (result < 0) break;
      if (result == 0) stdin_open = 0;
    }
    if (!released) {
      int published = 0;
#if defined(__linux__)
      published = worker_published(baseline);
#elif defined(__APPLE__)
      int extras = extra_children(getppid(), getpid());
      if (extras > 0) saw_helper = 1;
      published = saw_marker && saw_helper && extras == 0;
#endif
      if (published) {
        kill(child, SIGKILL);
        released = 1;
        hold_until = now_ms() + 2000;
      } else if (now_ms() - start > 2500) {
        break;
      }
    } else if (now_ms() >= hold_until) {
      break;
    }
  }
  kill(child, SIGKILL);
  waitpid(child, NULL, 0);
  close(master);
  return asked_to_stop ? 1 : (released ? 0 : 1);
}
