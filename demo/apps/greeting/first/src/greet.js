export function greet(name) {
  if (name === "") return { ok: false, message: "Please enter a name." };
  return { ok: true, message: `Hello, ${name}!` };
}
