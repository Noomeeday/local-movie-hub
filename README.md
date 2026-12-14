# Local Movie Hub

A lightweight, zero-dependency local WiFi movie streaming server that scans `D:\` for video files and serves them to any device on your network.

## Features
- Scans `D:\` for `.mp4`, `.mkv`, `.webm`, `.mov`, `.avi`, and `.m4v` files
- HTTP Range (`206 Partial Content`) support for smooth seeking
- Automatic `.srt` to `.vtt` subtitle conversion
- Dark-mode responsive UI with search and library rescanning

## Usage
```bash
node server.js
```
Then open `http://localhost:8080` on your PC or `http://<YOUR_LOCAL_IP>:8080` on any device connected to the same WiFi.
