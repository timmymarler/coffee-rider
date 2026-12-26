#import <MapKit/MapKit.h>
#import <React/RCTComponent.h>
#import <React/RCTViewManager.h>
#import <float.h>
#import <math.h>

@interface CoffeeRiderRouteGestureView : UIView <UIGestureRecognizerDelegate>
@property (nonatomic, copy) NSArray<NSDictionary *> *routeCoordinates;
@property (nonatomic, assign) BOOL routeEditingEnabled;
@property (nonatomic, copy) RCTDirectEventBlock onRouteDrag;
@end

@implementation CoffeeRiderRouteGestureView {
  UILongPressGestureRecognizer *_routeGesture;
  CLLocationCoordinate2D _startCoordinate;
  CGPoint _startPoint;
  UIView *_dragMarker;
}

- (instancetype)initWithFrame:(CGRect)frame {
  if ((self = [super initWithFrame:frame])) {
    _routeGesture = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(handleRouteGesture:)];
    _routeGesture.minimumPressDuration = 0.35;
    _routeGesture.allowableMovement = 12;
    _routeGesture.delegate = self;
    _routeGesture.enabled = NO;
    [self addGestureRecognizer:_routeGesture];
  }
  return self;
}

- (void)setRouteEditingEnabled:(BOOL)routeEditingEnabled {
  _routeEditingEnabled = routeEditingEnabled;
  _routeGesture.enabled = routeEditingEnabled;
  if (!routeEditingEnabled) {
    [_dragMarker removeFromSuperview];
    _dragMarker = nil;
  }
}

- (MKMapView *)findMapView:(UIView *)view {
  if ([view isKindOfClass:[MKMapView class]]) return (MKMapView *)view;
  for (UIView *child in view.subviews) {
    MKMapView *map = [self findMapView:child];
    if (map) return map;
  }
  return nil;
}

- (BOOL)gestureRecognizerShouldBegin:(UIGestureRecognizer *)gestureRecognizer {
  if (!self.routeEditingEnabled || self.routeCoordinates.count < 2 || gestureRecognizer.numberOfTouches != 1) return NO;
  MKMapView *map = [self findMapView:self];
  if (!map) return NO;
  CGPoint touch = [gestureRecognizer locationInView:map];
  for (id<MKAnnotation> annotation in map.annotations) {
    CGPoint marker = [map convertCoordinate:annotation.coordinate toPointToView:map];
    if (hypot(marker.x - touch.x, marker.y - touch.y) <= 32) return NO;
  }

  CGFloat closest = CGFLOAT_MAX;
  CGPoint previous = CGPointZero;
  BOOL hasPrevious = NO;
  for (NSDictionary *entry in self.routeCoordinates) {
    NSNumber *latitude = entry[@"latitude"];
    NSNumber *longitude = entry[@"longitude"];
    if (![latitude isKindOfClass:[NSNumber class]] || ![longitude isKindOfClass:[NSNumber class]]) return NO;
    CLLocationCoordinate2D coordinate = CLLocationCoordinate2DMake(latitude.doubleValue, longitude.doubleValue);
    if (!CLLocationCoordinate2DIsValid(coordinate)) return NO;
    CGPoint current = [map convertCoordinate:coordinate toPointToView:map];
    if (hasPrevious) {
      CGFloat deltaX = current.x - previous.x;
      CGFloat deltaY = current.y - previous.y;
      CGFloat lengthSquared = deltaX * deltaX + deltaY * deltaY;
      CGFloat fraction = lengthSquared > 0 ? ((touch.x - previous.x) * deltaX + (touch.y - previous.y) * deltaY) / lengthSquared : 0;
      fraction = MAX(0, MIN(1, fraction));
      closest = MIN(closest, hypot(touch.x - previous.x - fraction * deltaX, touch.y - previous.y - fraction * deltaY));
    }
    previous = current;
    hasPrevious = YES;
  }
  if (closest > 32) return NO;
  _startCoordinate = [map convertPoint:touch toCoordinateFromView:map];
  _startPoint = [gestureRecognizer locationInView:self];
  return CLLocationCoordinate2DIsValid(_startCoordinate);
}

- (void)handleRouteGesture:(UILongPressGestureRecognizer *)gesture {
  if (gesture.state == UIGestureRecognizerStateBegan) {
    _dragMarker = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 24, 24)];
    _dragMarker.backgroundColor = [UIColor colorWithRed:1 green:216.0/255.0 blue:92.0/255.0 alpha:1];
    _dragMarker.layer.cornerRadius = 12;
    _dragMarker.layer.borderWidth = 2;
    _dragMarker.layer.borderColor = UIColor.whiteColor.CGColor;
    _dragMarker.userInteractionEnabled = NO;
    _dragMarker.center = _startPoint;
    [self addSubview:_dragMarker];
  } else if (gesture.state == UIGestureRecognizerStateChanged) {
    _dragMarker.center = [gesture locationInView:self];
  } else if (gesture.state == UIGestureRecognizerStateEnded) {
    CGPoint endPoint = [gesture locationInView:self];
    MKMapView *map = [self findMapView:self];
    if (self.routeEditingEnabled && map && hypot(endPoint.x - _startPoint.x, endPoint.y - _startPoint.y) > 8) {
      CLLocationCoordinate2D end = [map convertPoint:[gesture locationInView:map] toCoordinateFromView:map];
      if (CLLocationCoordinate2DIsValid(end) && self.onRouteDrag) {
        self.onRouteDrag(@{
          @"startLatitude": @(_startCoordinate.latitude),
          @"startLongitude": @(_startCoordinate.longitude),
          @"endLatitude": @(end.latitude),
          @"endLongitude": @(end.longitude),
        });
      }
    }
    [_dragMarker removeFromSuperview];
    _dragMarker = nil;
  } else if (gesture.state == UIGestureRecognizerStateCancelled || gesture.state == UIGestureRecognizerStateFailed) {
    [_dragMarker removeFromSuperview];
    _dragMarker = nil;
  }
}

@end

@interface CoffeeRiderRouteGestureViewManager : RCTViewManager
@end

@implementation CoffeeRiderRouteGestureViewManager
RCT_EXPORT_MODULE(CoffeeRiderRouteGestureView)
RCT_EXPORT_VIEW_PROPERTY(routeCoordinates, NSArray)
RCT_EXPORT_VIEW_PROPERTY(routeEditingEnabled, BOOL)
RCT_EXPORT_VIEW_PROPERTY(onRouteDrag, RCTDirectEventBlock)

+ (BOOL)requiresMainQueueSetup { return YES; }
- (UIView *)view { return [CoffeeRiderRouteGestureView new]; }
@end