import { Toolbar, ToolbarRadioButton, ToolbarRadioGroup } from '@fluentui/react-components';
import { parseUnit, type BurndownUnit } from '../../../domain/pace/unit';

export function UnitControl(props: { unit: BurndownUnit; onChange: (unit: BurndownUnit) => void }) {
  return (
    <Toolbar
      size="small"
      aria-label="Burndown unit"
      checkedValues={{ unit: [props.unit] }}
      onCheckedValueChange={(_, data) => {
        const next = parseUnit(data.checkedItems[0]);
        if (next) props.onChange(next);
      }}
    >
      <ToolbarRadioGroup>
        <ToolbarRadioButton name="unit" value="points" appearance="subtle">
          Points
        </ToolbarRadioButton>
        <ToolbarRadioButton name="unit" value="count" appearance="subtle">
          Count
        </ToolbarRadioButton>
      </ToolbarRadioGroup>
    </Toolbar>
  );
}
