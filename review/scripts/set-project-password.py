#!/usr/bin/env python3
"""Set a review project's password (the one /p/<slug> asks for).

Usage: python3 scripts/set-project-password.py <project slug>
Prompts for the new password without echoing it; only the salted PBKDF2 hash
(same scheme as src/lib/crypto.ts: SHA-256, 100,000 iterations) is written.
"""
import getpass, hashlib, os, re, subprocess, sys, time

if len(sys.argv) != 2 or not re.fullmatch(r'[A-Za-z0-9_-]+', sys.argv[1]):
    sys.exit('usage: set-project-password.py <project slug>')
slug = sys.argv[1]
pw = getpass.getpass('New password: ')
if not pw or pw != getpass.getpass('Again: '):
    sys.exit('Passwords empty or did not match; nothing changed.')
salt = os.urandom(16)
h = hashlib.pbkdf2_hmac('sha256', pw.encode(), salt, 100_000, 32)
# access_from signs out everyone already in, as changing it in the app does.
now = int(time.time() * 1000)
sql = (f"UPDATE albums SET access_from={now} WHERE password_hash IS NULL AND project_id=(SELECT id FROM projects WHERE slug='{slug}'); "
       f"UPDATE projects SET password_hash='{h.hex()}', password_salt='{salt.hex()}', access_from={now} WHERE slug='{slug}' RETURNING id")
here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
r = subprocess.run(['npx', 'wrangler', 'd1', 'execute', 'review-db', '--remote', '--json', '--command', sql],
                   cwd=here, capture_output=True, text=True)
print('Password updated. Everyone has to enter it to get back in.' if '"id"' in r.stdout else f'No project changed.\n{r.stdout[-400:]}{r.stderr[-400:]}')
