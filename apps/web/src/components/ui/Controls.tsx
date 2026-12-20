import { Button, Input, Select, Textarea } from "@crackrammer/prism-design-react";
import type { ComponentProps } from "react";

// Keep Rover's compact layouts, native refs and explicit form submission.
export function Action(props: ComponentProps<typeof Button>) {
  return <Button data-rover-control="" {...props} />;
}
export function Field(props: ComponentProps<typeof Input>) {
  return <Input data-rover-control="" {...props} />;
}
export function Choice(props: ComponentProps<typeof Select>) {
  return <Select data-rover-control="" {...props} />;
}
export function TextField(props: ComponentProps<typeof Textarea>) {
  return <Textarea data-rover-control="" {...props} />;
}
