export function greet(name) {
  const clean = name.trim();
  if (clean === "") return { ok: false, message: "Please enter a name." };
  return { ok: true, message: `Hello, ${clean}!` };
}
