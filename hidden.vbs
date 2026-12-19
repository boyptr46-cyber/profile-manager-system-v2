' Menjalankan server tanpa jendela CMD (0 = tersembunyi)
' Memakai Node.js portable di folder .node bila ada,
' selain itu node dari PATH.
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = appDir
nodeExe = appDir & "\.node\node.exe"
If fso.FileExists(nodeExe) Then
  cmd = "cmd /c " & Chr(34) & nodeExe & Chr(34) & " server.js > data\server.log 2>&1"
Else
  cmd = "cmd /c node server.js > data\server.log 2>&1"
End If
sh.Run cmd, 0, False
