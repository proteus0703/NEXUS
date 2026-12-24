const form = document.getElementById("form");
const result = document.getElementById("result");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  result.dataset.state = "waiting";
  const name = document.getElementById("name").value;
  const reply = await (await fetch(`/greet?name=${encodeURIComponent(name)}`)).json();
  result.textContent = reply.message;
  result.dataset.state = reply.ok ? "ok" : "error";
});
