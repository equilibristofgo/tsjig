/** Task represents a single item in the task UI. */
export interface Task {
  id: string;
  title: string;
  completed: boolean;
}

/** CreateTaskInput carries validated user input for creating a Task. */
export interface CreateTaskInput {
  title: string;
}
