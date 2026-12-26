import React from 'react';
import { Platform, requireNativeComponent, UIManager, View } from 'react-native';

const NativeRouteDragSurface = Platform.OS === 'ios' && UIManager.getViewManagerConfig('CoffeeRiderRouteGestureView')
  ? requireNativeComponent('CoffeeRiderRouteGestureView')
  : null;

export default function RouteDragSurface({ children, style, routeCoordinates, routeEditingEnabled, onRouteDrag }) {
  if (!NativeRouteDragSurface) return <View style={style}>{children}</View>;
  return (
    <NativeRouteDragSurface style={style} routeCoordinates={routeCoordinates} routeEditingEnabled={routeEditingEnabled} onRouteDrag={onRouteDrag}>
      {children}
    </NativeRouteDragSurface>
  );
}