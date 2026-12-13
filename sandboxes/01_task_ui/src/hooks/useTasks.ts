import { CreateTaskInput, Task } from "../types/task";

/** TaskState models the immutable task collection managed by useTasks. */
export interface TaskState {
  tasks: Task[];
  addTask: (input: CreateTaskInput) => Task;
  toggleTask: (id: string) => void;
}

/** useTasks creates and manages an in-memory list of Task items. */
export function useTasks(initial: Task[] = []): TaskState {
  const tasks = [...initial];
  const addTask = (input: CreateTaskInput): Task => {
    const trimmed = input.title.trim();
    if (!trimmed) {
      throw new Error("title cannot be empty");
    }
    const created: Task = { id: `task-${tasks.length + 1}`, title: trimmed, completed: false };
    tasks.push(created);
    return created;
  };
  const toggleTask = (id: string): void => {
    const found = tasks.find((t) => t.id === id);
    if (found) found.completed = !found.completed;
  };
  return { tasks, addTask, toggleTask };
}
