# /// script
# requires-python = ">=3.10"
# dependencies = ["asyncssh==2.24.2", "bcrypt"]
# ///
"""Exercise LightXTerm authentication against a loopback SSH server."""

import asyncio
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import asyncssh


def create_fixture(root):
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    plain = asyncssh.generate_private_key("ssh-ed25519")
    encrypted = asyncssh.generate_private_key("ssh-ed25519")
    pem = asyncssh.generate_private_key("ssh-rsa", key_size=2048)
    certified = asyncssh.generate_private_key("ssh-ed25519")
    ca = asyncssh.generate_private_key("ssh-ed25519")

    (root / "plain-fixture-key").write_bytes(plain.export_private_key("openssh"))
    (root / "fixture.pem").write_bytes(pem.export_private_key("pkcs1-pem"))
    (root / "私钥 有口令").write_bytes(
        encrypted.export_private_key("openssh", passphrase="fixture-only-passphrase")
    )
    (root / "cert-fixture-key").write_bytes(certified.export_private_key("openssh"))
    certificate = ca.generate_user_certificate(certified, "lightxterm-loopback", principals=["certuser"])
    for name in ("cert-fixture-key-cert.pub", "explicit-cert.pub"):
        (root / name).write_bytes(certificate.export_certificate("openssh"))
    for key, filename in ((encrypted, "encrypted-cert.pub"), (pem, "rsa-cert.pub")):
        certificate = ca.generate_user_certificate(key, "lightxterm-loopback", principals=["certuser"])
        (root / filename).write_bytes(certificate.export_certificate("openssh"))

    authorized_keys = {key.get_fingerprint() for key in (plain, encrypted, pem)}
    ca_fingerprint = ca.get_fingerprint()

    class Server(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == "keyuser" and key.get_fingerprint() in authorized_keys

        def validate_ca_key(self, username, key):
            return username == "certuser" and key.get_fingerprint() == ca_fingerprint

        def password_auth_supported(self):
            return True

        def validate_password(self, username, password):
            return username == "passworduser" and password == "fixture-only-password"

    return host_key, Server


async def run_shell(process):
    peer_port = process.get_extra_info("peername")[1]
    if process.command == "lightxterm-mcp-fixture":
        process.stdout.write(f"fixture-stdout:{peer_port}\n")
        process.stderr.write("fixture-stderr\n")
        process.exit(7)
        return
    if process.term_type == "lightxterm-mcp-fixture":
        process.stdout.write(f"{peer_port}\n")
        await process.stdin.readline()
        process.stdout.write("fixture-pty-still-open\n")
        process.exit(0)
        return
    process.stdout.write("fixture-shell\n")
    process.exit(0)


async def main():
    with TemporaryDirectory(prefix="lightxterm-ssh-auth-") as directory:
        root = Path(directory)
        host_key, server = create_fixture(root)
        sftp_root = root / "sftp"
        sftp_root.mkdir()

        def sftp_server(channel):
            peer_port = channel.get_extra_info("peername")[1]
            with (root / "sftp-peers").open("a", encoding="utf-8") as peers:
                peers.write(f"{peer_port}\n")
            return asyncssh.SFTPServer(channel, chroot=str(sftp_root))

        async with asyncssh.listen(
            "127.0.0.1", 0, server_factory=server, server_host_keys=[host_key],
            process_factory=run_shell,
            sftp_factory=sftp_server,
        ) as listener:
            (root / "port").write_text(str(listener.get_port()), encoding="utf-8")
            result = await asyncio.to_thread(
                subprocess.run,
                ["cargo", "test", "--lib", "--manifest-path", "src-tauri/Cargo.toml",
                 "tests::ssh_auth_loopback", "--", "--ignored", "--exact", "--nocapture"],
                cwd=Path(__file__).resolve().parents[1],
                env={**os.environ, "LIGHTXTERM_SSH_TEST_FIXTURE": directory},
                check=False,
            )
            return result.returncode


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
