import assert from "node:assert/strict";
import test from "node:test";
import { buildShoppingList } from "../src/google-tasks.ts";

test("a shopping list is tidied: bullets stripped, duplicates dropped, order kept", () => {
  const list = buildShoppingList({ title: "  Groceries ", items: ["Milk", " - Eggs", "milk", "☐ Bread", "", "[ ] Butter"] });
  assert.deepEqual(list, { title: "Groceries", items: ["Milk", "Eggs", "Bread", "Butter"], recipe: null });
});

test("the recipe link must be http(s); its title defaults to Recipe", () => {
  const list = buildShoppingList({ title: "Chicken Parmesan", items: ["Chicken"], recipeUrl: "https://www.allrecipes.com/recipe/223042/" });
  assert.deepEqual(list.recipe, { title: "Recipe", url: "https://www.allrecipes.com/recipe/223042/" });
  assert.throws(() => buildShoppingList({ title: "x", items: ["a"], recipeUrl: "javascript:alert(1)" }), /http or https/);
  assert.throws(() => buildShoppingList({ title: "x", items: ["a"], recipeUrl: "not a url" }), /not a valid URL/);
});

test("empty or oversized lists are refused; a missing title gets a default", () => {
  assert.throws(() => buildShoppingList({ title: "x", items: [" ", "-"] }), /no items/);
  assert.throws(() => buildShoppingList({ title: "x", items: Array.from({ length: 101 }, (_, i) => `item ${i}`) }), /at most 100/);
  assert.equal(buildShoppingList({ title: "", items: ["a"] }).title, "Shopping list");
  assert.equal(buildShoppingList({ title: "x", items: ["a\u0007b"] }).items[0], "a b", "control characters removed");
});
