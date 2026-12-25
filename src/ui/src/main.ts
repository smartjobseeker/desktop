import { mount } from "svelte";
import App from "./App.svelte";
import "./app.css";

// Svelte 5 components are functions: `new App(...)`, the Svelte 4 way, throws
// at start and leaves the window empty. It type-checks all the same, because
// a component without runes is still typed as a class.
const app = mount(App, {
  target: document.getElementById("app")!,
});

export default app;
