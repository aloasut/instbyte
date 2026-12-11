// Quit a GUI app the way the Dock, the Finder and Activity Monitor do: from
// outside the process, through LaunchServices. Built by lifecycle.mjs.
//
//   cc -framework AppKit -fobjc-arc -o quittool quittool.m && ./quittool <pid>

#import <AppKit/AppKit.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 2) {
      fprintf(stderr, "usage: quittool <pid>\n");
      return 3;
    }
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)atoi(argv[1])];
    if (!app) {
      fprintf(stderr, "no running application with pid %s\n", argv[1]);
      return 2;
    }
    if (![app terminate]) {
      fprintf(stderr, "the request to quit pid %s was not accepted\n", argv[1]);
      return 1;
    }
  }
  return 0;
}