// NEXUS credential helper (NEXUS-06): Windows data protection (DPAPI), current user. C# 5, built on demand with the
// compiler that ships with .NET Framework.
//
//   vault.exe protect <name>     file descriptor 3: base64 of the value   -> file descriptor 4: base64 of the protected bytes
//   vault.exe unprotect <name>   file descriptor 3: base64 of the bytes   -> file descriptor 4: base64 of the value
//
// Values travel only through those two pipes: never the command line, the environment, standard output or standard error.
// <name> is not secret. It is mixed into the protection so that one stored file cannot stand in for another.
//
// DPAPI (current user) does NOT protect a value from other programs running as the same Windows user: any of them can ask
// Windows to unprotect the same bytes. The name mixed in is not a key.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

static class Vault
{
    // The C runtime sets up the descriptors the parent process passed; .NET itself only knows the three standard ones.
    [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int _read(int descriptor, byte[] buffer, uint count);

    [DllImport("msvcrt.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int _write(int descriptor, byte[] buffer, uint count);

    const int Input = 3;
    const int Output = 4;
    const int MaxInput = 128 * 1024;

    static int Main(string[] args)
    {
        if (args.Length != 2 || (args[0] != "protect" && args[0] != "unprotect"))
        {
            Console.Error.WriteLine("usage: vault protect|unprotect <name>");
            return 2;
        }
        byte[] given = null;
        byte[] result = null;
        try
        {
            given = Convert.FromBase64String(Encoding.ASCII.GetString(ReadAll()));
            byte[] entropy = Encoding.UTF8.GetBytes("nexus-vault/1:" + args[1]);
            result = args[0] == "protect"
                ? ProtectedData.Protect(given, entropy, DataProtectionScope.CurrentUser)
                : ProtectedData.Unprotect(given, entropy, DataProtectionScope.CurrentUser);
            WriteAll(Encoding.ASCII.GetBytes(Convert.ToBase64String(result)));
            return 0;
        }
        catch (Exception e)
        {
            // The kind of failure only: a message might quote what was being handled.
            Console.Error.WriteLine(e.GetType().Name);
            return 1;
        }
        finally
        {
            if (given != null) Array.Clear(given, 0, given.Length);
            if (result != null) Array.Clear(result, 0, result.Length);
        }
    }

    static byte[] ReadAll()
    {
        using (MemoryStream all = new MemoryStream())
        {
            byte[] buffer = new byte[4096];
            for (;;)
            {
                int n = _read(Input, buffer, (uint)buffer.Length);
                if (n < 0) throw new IOException("read");
                if (n == 0) return all.ToArray();
                all.Write(buffer, 0, n);
                if (all.Length > MaxInput) throw new IOException("too long");
            }
        }
    }

    static void WriteAll(byte[] data)
    {
        int done = 0;
        while (done < data.Length)
        {
            byte[] rest = new byte[data.Length - done];
            Array.Copy(data, done, rest, 0, rest.Length);
            int n = _write(Output, rest, (uint)rest.Length);
            if (n <= 0) throw new IOException("write");
            done += n;
        }
    }
}
