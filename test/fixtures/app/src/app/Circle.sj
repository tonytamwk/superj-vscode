package app;

public class Circle implements Shape {
    double r;

    public Circle(double r) { this.r = r; }

    public double area() { return 3.0 * r * r; }
}
