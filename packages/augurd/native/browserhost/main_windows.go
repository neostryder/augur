package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func main() {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}
	dir := filepath.Dir(exe)
	args := append([]string{filepath.Join(dir, "browser-native.mjs")}, os.Args[1:]...)
	host := exec.Command(filepath.Join(dir, "augur-node.exe"), args...)
	host.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x08000000}
	host.Stdin, host.Stdout, host.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := host.Run(); err != nil {
		os.Exit(1)
	}
}
