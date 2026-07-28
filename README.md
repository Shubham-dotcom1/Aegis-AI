# Aegis AI - Backend (Version 1.0)

Aegis AI is the AI-powered operating layer for Finance & Accounting Teams. This backend MVP automates the repetitive **Client Document Collection Workflow** using Node.js, Express, Supabase, and Google Gemini AI.

## 🚀 Features

*   **Multi-tenant Architecture:** Manage multiple organizations and clients seamlessly.
*   **Document Workflow Engine:** Automatically track which documents are pending from clients (e.g., Bank Statements, Invoices).
*   **AI Document Classification:** Uses Google Gemini API to read incoming client emails/attachments and automatically classify them.
*   **Reminder Engine:** A built-in Cron job that identifies missing documents and triggers follow-ups.
*   **Supabase Integration:** Secure, scalable PostgreSQL database schema for structured data and file storage.

## 🛠️ Tech Stack

*   **Runtime:** Node.js (TypeScript)
*   **Framework:** Express.js
*   **Database & Auth:** Supabase (PostgreSQL)
*   **AI Capabilities:** Google Gemini (`gemini-3.5-flash`) via `@google/genai`
*   **Development Tools:** `tsx` for fast TypeScript execution, `nodemon` for auto-restarts

## ⚙️ Setup & Installation

### 1. Clone & Install Dependencies
```bash
git clone <your-repo-url>
cd aegis-ai
npm install
```

### 2. Environment Variables
Create a `.env` file in the root directory (you can use `.env.example` as a template):
```env
PORT=3000
SUPABASE_URL=https://<your-project-id>.supabase.co
SUPABASE_SERVICE_KEY=<your-service-role-key>
GEMINI_API_KEY=<your-gemini-api-key>
```

### 3. Database Setup (Supabase)
Navigate to your Supabase Dashboard -> **SQL Editor**, and run the entire SQL script found in `supabase/schema.sql` to generate the necessary tables and relationships.

## 🏃 Running the Application

**Development Mode** (with auto-reload):
```bash
npm run dev
```
*The server will start on `http://localhost:3000`.*

**Production Build**:
```bash
npm run build
npm start
```

## 📡 Core API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/organizations` | Create a new accounting firm/organization. |
| `GET` | `/api/v1/organizations` | List all organizations. |
| `POST` | `/api/v1/clients` | Add a new client under an organization. |
| `GET` | `/api/v1/clients/:id` | Fetch specific client details. |
| `POST` | `/api/v1/requests` | Initialize a document request workflow (e.g., Request Bank Statement). |
| `GET` | `/api/v1/requests` | Fetch pending workflow requests. |
| `POST` | `/api/v1/webhooks/incoming-email`| Mock webhook to receive client emails, classify attachments via AI, and auto-update workflow. |

## 🧪 Testing

You can use standard tools like **Postman** or **cURL** to interact with the API. A simple way to test the AI classification is by sending a `multipart/form-data` request with a dummy `.txt` or `.pdf` file to the `/incoming-email` webhook.

---
*Built with ❤️ for accounting automation.*
