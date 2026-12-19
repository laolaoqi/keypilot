@echo off
chcp 936 >nul
cd /d "C:\Users\Administrator\Doubao\skills\keypilot"
if exist "_boot.log" del /q "_boot.log" >nul 2>&1
echo === boot %DATE% %TIME% === > "_boot.log"
whoami /groups | findstr /C:"S-1-16-12288" >> "_boot.log"
"C:\Program Files\nodejs\node.exe" kp-daemon.js >> "_boot.log" 2>&1
