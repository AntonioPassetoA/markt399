import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { signUpSchema } from "@/lib/validations";
import { rateLimit, getClientIp } from "@/lib/rateLimit";

// Limite anti-abuso do cadastro de contas: 5 tentativas por IP a cada 5 minutos.
const RL_LIMIT = 5;
const RL_WINDOW_MS = 5 * 60_000;

// Cria o usuário no Supabase Auth (já confirmado) e o perfil correspondente.
// Usa service_role para que o fluxo funcione mesmo com confirmação de e-mail ativa.
export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = rateLimit(`register:${ip}`, RL_LIMIT, RL_WINDOW_MS);
  if (!rl.allowed) {
    return NextResponse.json(
      {
        error:
          "Muitas tentativas em pouco tempo. Aguarde um instante e tente novamente.",
      },
      {
        status: 429,
        headers: { "Retry-After": String(rl.retryAfterSeconds) },
      }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Requisição inválida." }, { status: 400 });
  }

  const parsed = signUpSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.errors[0]?.message || "Dados inválidos." },
      { status: 400 }
    );
  }

  const { name, email, whatsapp, password } = parsed.data;
  const admin = createAdminClient();

  // Segurança: o cadastro é público e cria a conta já confirmada, sem provar
  // que a pessoa é dona do e-mail. Por isso ele NUNCA concede admin: quem
  // registrasse primeiro um e-mail de ADMIN_EMAILS viraria administrador.
  // Contas de admin devem ser criadas pelo painel do Supabase (ver README).
  const adminEmails = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (adminEmails.includes(email.toLowerCase())) {
    return NextResponse.json(
      { error: "Não foi possível criar a conta." },
      { status: 400 }
    );
  }
  const role = "user";

  const { data: created, error: createError } =
    await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name, whatsapp },
    });

  if (createError || !created.user) {
    const msg = createError?.message?.includes("already")
      ? "Este e-mail já está cadastrado."
      : "Não foi possível criar a conta.";
    return NextResponse.json({ error: msg }, { status: 400 });
  }

  const { error: profileError } = await admin.from("profiles").insert({
    id: created.user.id,
    name,
    email,
    whatsapp,
    role,
  });

  if (profileError) {
    // Desfaz a criação do usuário para não deixar conta órfã.
    await admin.auth.admin.deleteUser(created.user.id);
    return NextResponse.json(
      { error: "Não foi possível criar o perfil do usuário." },
      { status: 500 }
    );
  }

  return NextResponse.json({ success: true });
}
