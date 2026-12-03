import { use } from 'echarts/core';
import { BarChart, LineChart, ScatterChart } from 'echarts/charts';
import {
  AxisPointerComponent, BrushComponent, DataZoomInsideComponent, GridComponent,
  MarkAreaComponent, MarkLineComponent, TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

use([
  BarChart, LineChart, ScatterChart, CanvasRenderer, GridComponent, AxisPointerComponent,
  BrushComponent, DataZoomInsideComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent,
]);

export { format, init } from 'echarts/core';
export type { EChartsType as ECharts } from 'echarts/core';
export type { EChartsOption } from 'echarts';
