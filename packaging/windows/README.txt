Point Cloud Tool
================

Starting it
-----------
1. Unzip this folder anywhere, for example to your Desktop. Don't run it from
   inside the zip.
2. Double-click point-cloud-tool.exe.
   Windows may say "Windows protected your PC", because the program isn't
   signed. Click "More info", then "Run anyway".
3. A black window opens, and then the viewer opens in your browser.
   Keep the black window open while you work. Closing it stops the tool.

Use a current Chrome, Edge or Firefox. If the browser doesn't open by itself,
open the address that the black window shows, usually http://127.0.0.1:3000.

Plots
-----
Click the plot name at the top left, or press Ctrl+O, to choose a plot. The
"samples" folder next to the program holds example plots, if this release
ships any. To open your own LAS/LAZ files, drop one on the browser window, or
add a folder of them under "Folders..." in the plot list.

The tool never changes your files: it copies each file the first time you
open it and keeps your edits next to the copy, in
%LOCALAPPDATA%\point-cloud-tool\plots. Export the edited labels with
"⋯ → Export LAZ" (the ⋯ button at the top right).

Getting around
--------------
Drag to orbit, right-drag to pan, scroll to zoom. The line at the bottom of
the view says what the mouse and keys do at the moment. Ctrl+K lists every
command with its key.

The Segment tool
----------------
Segment (key S) selects an object with one click. It needs the SNAP service,
which runs only on an NVIDIA GPU and isn't part of this download. Without it,
the tool says that it is off. Everything else works without it.

More: https://github.com/AntonHackl/Point-Cloud-Tool
