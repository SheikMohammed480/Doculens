"""
Enterprise Multi-Tenant Authentication & Role-Based Access Control (RBAC).
Provides:
- SQLite persistence for users and document permissions
- Salted password hashing (PBKDF2-HMAC-SHA256)
- Signed JWT token generation and verification
- Document authorization rules: Admin (All), Auditor (Contracts & Invoices), User (Owned + Public)
"""

import os
import sqlite3
import hashlib
import secrets
import jwt
from datetime import datetime, timedelta
from typing import Dict, Any, List, Optional

JWT_ALGORITHM = "HS256"
JWT_EXPIRATION_HOURS = 24
MIN_PASSWORD_LENGTH = 6

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "data")
DB_PATH = os.path.join(DATA_DIR, "enterprise_auth.db")
JWT_SECRET_FILE = os.path.join(DATA_DIR, ".jwt_secret")


def _load_jwt_secret() -> str:
    """
    Resolve the JWT signing key without ever hardcoding it in source:
    1. JWT_SECRET environment variable (recommended for production).
    2. A random key generated once and persisted to data/.jwt_secret (git-ignored).
    """
    env_secret = os.environ.get("JWT_SECRET", "").strip()
    if env_secret:
        return env_secret
    os.makedirs(DATA_DIR, exist_ok=True)
    if os.path.exists(JWT_SECRET_FILE):
        with open(JWT_SECRET_FILE, "r", encoding="utf-8") as f:
            existing = f.read().strip()
        if existing:
            return existing
    generated = secrets.token_hex(32)
    with open(JWT_SECRET_FILE, "w", encoding="utf-8") as f:
        f.write(generated)
    return generated


JWT_SECRET = _load_jwt_secret()

class AuthManager:
    def __init__(self, db_path: str = DB_PATH):
        self.db_path = db_path
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self._init_db()
        self._seed_default_users_and_permissions()

    def _get_connection(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self):
        with self._get_connection() as conn:
            cursor = conn.cursor()
            # 1. Users Table
            cursor.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT UNIQUE NOT NULL,
                full_name TEXT NOT NULL,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user', -- 'admin', 'auditor', 'user'
                department TEXT DEFAULT 'general',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            """)

            # 2. Document Access Control Table
            cursor.execute("""
            CREATE TABLE IF NOT EXISTS document_permissions (
                id TEXT PRIMARY KEY,
                document_filename TEXT UNIQUE NOT NULL,
                owner_user_id TEXT NOT NULL,
                is_public INTEGER DEFAULT 0, -- 1 = public, 0 = restricted
                allowed_roles TEXT DEFAULT 'admin', -- comma-separated: 'admin,auditor,user'
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            """)
            conn.commit()

    @staticmethod
    def _hash_password(password: str, salt: str) -> str:
        return hashlib.pbkdf2_hmac(
            'sha256',
            password.encode('utf-8'),
            salt.encode('utf-8'),
            100000
        ).hex()

    def _seed_default_users_and_permissions(self):
        default_users = [
            ("usr-admin", "admin", "System Administrator", "admin@doculens.corp",
             os.environ.get("ADMIN_PASSWORD", "admin123"), "admin", "IT & Governance"),
            ("usr-auditor", "auditor", "Legal & Financial Auditor", "auditor@doculens.corp",
             os.environ.get("AUDITOR_PASSWORD", "auditor123"), "auditor", "Finance")
        ]
        # Passwords are only force-synced when an explicit env override is supplied,
        # so a password changed through the app is never silently reverted on restart.
        sync_passwords = {
            "admin": "ADMIN_PASSWORD" in os.environ,
            "auditor": "AUDITOR_PASSWORD" in os.environ,
        }

        with self._get_connection() as conn:
            cursor = conn.cursor()
            for uid, uname, fname, email, pwd, role, dept in default_users:
                cursor.execute("SELECT id, salt FROM users WHERE username = ?", (uname,))
                existing_user = cursor.fetchone()
                if not existing_user:
                    salt = secrets.token_hex(16)
                    pwd_hash = self._hash_password(pwd, salt)
                    cursor.execute("""
                        INSERT INTO users (id, username, full_name, email, password_hash, salt, role, department)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """, (uid, uname, fname, email, pwd_hash, salt, role, dept))
                else:
                    cursor.execute(
                        "UPDATE users SET role = ?, department = ? WHERE username = ?",
                        (role, dept, uname)
                    )
                    if sync_passwords.get(uname):
                        salt = existing_user["salt"]
                        pwd_hash = self._hash_password(pwd, salt)
                        cursor.execute(
                            "UPDATE users SET password_hash = ?, salt = ? WHERE username = ?",
                            (pwd_hash, salt, uname)
                        )

            # Seed permissions for sample documents
            doc_rules = [
                ("MSA_Acme_Cyberdyne_2024.pdf", "usr-auditor", 0, "admin,auditor"),
                ("SOW_Cloud_Infrastructure.pdf", "usr-auditor", 0, "admin,auditor"),
                ("INV_2024_081_Compliant.pdf", "usr-auditor", 0, "admin,auditor"),
                ("INV_2024_099_Disputed.pdf", "usr-auditor", 0, "admin,auditor"),
            ]

            for doc_name, owner_id, is_pub, roles in doc_rules:
                cursor.execute("SELECT id FROM document_permissions WHERE document_filename = ?", (doc_name,))
                existing_perm = cursor.fetchone()
                if not existing_perm:
                    pid = f"perm-{secrets.token_hex(8)}"
                    cursor.execute("""
                        INSERT INTO document_permissions (id, document_filename, owner_user_id, is_public, allowed_roles)
                        VALUES (?, ?, ?, ?, ?)
                    """, (pid, doc_name, owner_id, is_pub, roles))
                else:
                    cursor.execute("""
                        UPDATE document_permissions
                        SET owner_user_id = ?, is_public = ?, allowed_roles = ?
                        WHERE document_filename = ?
                    """, (owner_id, is_pub, roles, doc_name))

            conn.commit()

    def register_user(self, username: str, full_name: str, email: str, password: str, role: str = "user", department: str = "general") -> Dict[str, Any]:
        username = username.strip().lower()
        email = email.strip().lower()

        # Input validations
        if not username or len(username) < 3:
            raise ValueError("Username must be at least 3 characters long.")
        if not password or len(password) < MIN_PASSWORD_LENGTH:
            raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters long.")
        if not email or "@" not in email:
            raise ValueError("Please provide a valid corporate email address.")

        # Security Enforcement: All public sign-ups are strictly constrained to 'user' role
        role = "user"

        if username == "admin":
            raise ValueError("The 'admin' username is reserved and cannot be registered.")

        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT id FROM users WHERE username = ?", (username,))
            if cursor.fetchone():
                raise ValueError("This username is already taken. Please choose another username.")

            cursor.execute("SELECT id FROM users WHERE email = ?", (email,))
            if cursor.fetchone():
                raise ValueError("An account with this email address already exists. Please sign in.")

            user_id = f"usr-{secrets.token_hex(8)}"
            salt = secrets.token_hex(16)
            pwd_hash = self._hash_password(password, salt)

            cursor.execute("""
                INSERT INTO users (id, username, full_name, email, password_hash, salt, role, department)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """, (user_id, username, full_name, email, pwd_hash, salt, role, department))
            conn.commit()

            return {
                "id": user_id,
                "username": username,
                "full_name": full_name,
                "email": email,
                "role": role,
                "department": department
            }

    def authenticate_user_detailed(self, username: str, password: str) -> tuple:
        """
        Returns (user_dict, error_message).
        Provides clear, distinct feedback: missing input, user not found, or incorrect password.
        """
        username = username.strip().lower()
        if not username:
            return None, "Please enter your username or email address."
        if not password:
            return None, "Please enter your password."

        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (username, username))
            row = cursor.fetchone()
            if not row:
                return None, "User not found. Please verify your username/email or register a new account."

            expected_hash = self._hash_password(password, row["salt"])
            if secrets.compare_digest(expected_hash, row["password_hash"]):
                return {
                    "id": row["id"],
                    "username": row["username"],
                    "full_name": row["full_name"],
                    "email": row["email"],
                    "role": row["role"],
                    "department": row["department"]
                }, None
            return None, "Incorrect password. Please verify your password and try again."

    def authenticate_user(self, username: str, password: str) -> Optional[Dict[str, Any]]:
        user, _ = self.authenticate_user_detailed(username, password)
        return user

    def create_access_token(self, user_info: Dict[str, Any]) -> str:
        payload = {
            "sub": user_info["id"],
            "username": user_info["username"],
            "role": user_info["role"],
            "full_name": user_info["full_name"],
            "exp": datetime.utcnow() + timedelta(hours=JWT_EXPIRATION_HOURS),
            "iat": datetime.utcnow()
        }
        return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)

    def verify_token(self, token: str) -> Optional[Dict[str, Any]]:
        try:
            payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
            return payload
        except Exception:
            return None

    def get_user_permitted_documents(self, user_id: str, role: str) -> List[str]:
        """
        Calculates the exact list of document filenames this user has clearance to query.
        - Admin: full access to all documents.
        - Auditor: financial/legal contracts + owned + public.
        - User: only their owned documents + public.
        """
        if role == "admin":
            with self._get_connection() as conn:
                cursor = conn.cursor()
                cursor.execute("SELECT document_filename FROM document_permissions")
                rows = cursor.fetchall()
                return [r["document_filename"] for r in rows]

        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("""
                SELECT document_filename, owner_user_id, is_public, allowed_roles
                FROM document_permissions
            """)
            rows = cursor.fetchall()
            permitted = []
            for r in rows:
                doc = r["document_filename"]
                owner = r["owner_user_id"]
                is_pub = bool(r["is_public"])
                roles_list = [x.strip() for x in r["allowed_roles"].split(",")]

                # Condition 1: User is owner
                if owner == user_id:
                    permitted.append(doc)
                # Condition 2: Document is public
                elif is_pub:
                    permitted.append(doc)
                # Condition 3: Role-based clearance (for auditors)
                # Note: regular 'user' role is strictly isolated to their own uploaded documents
                elif role != "user" and role in roles_list:
                    permitted.append(doc)

            return permitted

    def assign_document_permission(self, document_filename: str, owner_user_id: str, is_public: bool = False, allowed_roles: str = "admin"):
        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT id FROM document_permissions WHERE document_filename = ?", (document_filename,))
            existing = cursor.fetchone()
            if existing:
                cursor.execute("""
                    UPDATE document_permissions 
                    SET owner_user_id = ?, is_public = ?, allowed_roles = ?
                    WHERE document_filename = ?
                """, (owner_user_id, 1 if is_public else 0, allowed_roles, document_filename))
            else:
                pid = f"perm-{secrets.token_hex(8)}"
                cursor.execute("""
                    INSERT INTO document_permissions (id, document_filename, owner_user_id, is_public, allowed_roles)
                    VALUES (?, ?, ?, ?, ?)
                """, (pid, document_filename, owner_user_id, 1 if is_public else 0, allowed_roles))
            conn.commit()

    def list_users(self) -> List[Dict[str, Any]]:
        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT id, username, full_name, email, role, department, created_at FROM users")
            return [dict(r) for r in cursor.fetchall()]

    # ---------- Additional account & document management ----------

    def change_password(self, user_id: str, current_password: str, new_password: str) -> None:
        if not new_password or len(new_password) < MIN_PASSWORD_LENGTH:
            raise ValueError(f"New password must be at least {MIN_PASSWORD_LENGTH} characters long.")
        with self._get_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT salt, password_hash FROM users WHERE id = ?", (user_id,))
            row = cursor.fetchone()
            if not row:
                raise ValueError("User not found.")
            if not secrets.compare_digest(self._hash_password(current_password, row["salt"]), row["password_hash"]):
                raise ValueError("Current password is incorrect.")
            new_salt = secrets.token_hex(16)
            cursor.execute(
                "UPDATE users SET password_hash = ?, salt = ? WHERE id = ?",
                (self._hash_password(new_password, new_salt), new_salt, user_id)
            )
            conn.commit()

    def get_document_owner(self, document_filename: str) -> Optional[str]:
        with self._get_connection() as conn:
            row = conn.execute(
                "SELECT owner_user_id FROM document_permissions WHERE document_filename = ?",
                (document_filename,)
            ).fetchone()
            return row["owner_user_id"] if row else None

    def remove_document_permission(self, document_filename: str) -> None:
        with self._get_connection() as conn:
            conn.execute("DELETE FROM document_permissions WHERE document_filename = ?", (document_filename,))
            conn.commit()
