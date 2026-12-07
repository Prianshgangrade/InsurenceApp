"""`python -m app.keygen` - print a fresh PII_ENCRYPTION_KEY line to paste into services/profile/.env."""

from cryptography.fernet import Fernet

if __name__ == "__main__":
    print(f"PII_ENCRYPTION_KEY={Fernet.generate_key().decode()}")
