import {
  Button,
  Input,
  Select,
  Textarea,
} from "@crackrammer/prism-design-react";
import {
  Children,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from "react";

// Keep Rover's compact layouts, native refs and explicit form submission.
export function Action(props: ComponentProps<typeof Button>) {
  return <Button data-rover-control="" {...props} />;
}
export function Field(props: ComponentProps<typeof Input>) {
  return <Input data-rover-control="" {...props} />;
}
function optionText(node: ReactNode): string {
  return Children.toArray(node)
    .map((n) =>
      isValidElement<{ children?: ReactNode }>(n)
        ? optionText(n.props.children)
        : String(n),
    )
    .join("");
}

// Select.List owns focus, keyboard navigation, viewport bounds and portals.
// Keep existing declarative option labels, including numeric and empty keys.
type ChoiceProps = Pick<
  ComponentProps<"select">,
  | "value"
  | "children"
  | "className"
  | "aria-label"
  | "id"
  | "disabled"
  | "title"
> & {
  onChange?: (event: { target: { value: string } }) => void;
};
export function Choice({
  children,
  value,
  onChange,
  disabled,
  className,
  id,
  title,
  "aria-label": label,
}: ChoiceProps) {
  const options = Children.toArray(children).flatMap((node) => {
    if (!isValidElement<ComponentProps<"option">>(node)) return [];
    const text = optionText(node.props.children);
    return [
      {
        label: text,
        value: String(node.props.value ?? text),
        disabled: node.props.disabled,
      },
    ];
  });
  const key = String(value ?? options[0]?.value ?? "");
  const selected = options.find((o) => o.value === key);
  return (
    <span className={"rover-choice " + (className ?? "")} title={title}>
      <Select.List
        id={id}
        label={label || title || selected?.label || "Select"}
        options={options}
        value={[key]}
        disabled={disabled || !options.length}
        searchable={options.length > 10}
        maxHeight={320}
        minWidth={156}
        onChange={(keys) => {
          if (keys.length && keys[0] !== key)
            onChange?.({ target: { value: keys[0] } });
        }}
      />
    </span>
  );
}
export function TextField(props: ComponentProps<typeof Textarea>) {
  return <Textarea data-rover-control="" {...props} />;
}
