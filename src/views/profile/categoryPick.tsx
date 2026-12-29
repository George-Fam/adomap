import { Dropdown, Field, Option } from '@fluentui/react-components';
import type { StateCategory } from '../../api/generated/StateCategory';
import { categoryWords, STATE_CATEGORIES } from './profileEdit';

/** For a state that the process does not list: nobody but the person knows what it means. */
export function CategoryPick(props: {
  value: StateCategory;
  disabled: boolean;
  onPick: (category: StateCategory) => void;
}) {
  return (
    <Field label="Count as" orientation="horizontal" className="review-category">
      <Dropdown
        size="small"
        disabled={props.disabled}
        value={categoryWords(props.value)}
        selectedOptions={[props.value]}
        onOptionSelect={(_, d) => d.optionValue && props.onPick(d.optionValue as StateCategory)}
      >
        {STATE_CATEGORIES.map((c) => (
          <Option key={c} value={c}>
            {categoryWords(c)}
          </Option>
        ))}
      </Dropdown>
    </Field>
  );
}
